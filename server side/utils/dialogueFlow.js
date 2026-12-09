// Общие правила сборки диалога для терминала и экспорта.
//
// 1. Кому показывается вариант ответа (choice_options.option_audiences):
//    пусто — всем; иначе список через запятую из cavalier (Кавалер в Доме), exile (изгнанник), lancer.
//    Отбирает варианты клиент по профилю пилота (client side/scripts/pilot-tokens.js).
//
// 2. Единое продолжение выбора (conversations.continue_branch): после своих реплик каждый ответ
//    сходится в одну общую ветку. Терминал умеет только «вклеить ветку ответа», поэтому продолжение
//    разворачивается здесь: ответу достаётся составная ветка «свои реплики + общее продолжение».
//    Ответ без своей ветки ведёт сразу в продолжение; ветка, которая сама кончается выбором,
//    продолжение не получает (у её выбора — своё).

const OPTION_AUDIENCES = ['cavalier', 'exile', 'lancer'];

// '' — всем; иначе отсортированная строка из известных аудиторий. Все три — то же, что «всем».
function normalizeAudiences(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const picked = OPTION_AUDIENCES.filter(a => list.map(v => String(v).trim()).includes(a));
    return picked.length === OPTION_AUDIENCES.length ? '' : picked.join(',');
}

// Для клиента: массив аудиторий или null (всем).
function audiencesForClient(raw) {
    const normalized = normalizeAudiences(raw);
    return normalized ? normalized.split(',') : null;
}

// result — объект диалога для клиента: conversations (главная) и ветки { choiceId, responses }.
function expandContinuations(result) {
    const branchLines = key => (key && result[key] && Array.isArray(result[key].responses) ? result[key].responses : null);
    const lists = [result.conversations || []];
    Object.keys(result).forEach(key => {
        if (key !== 'conversations' && branchLines(key)) lists.push(result[key].responses);
    });

    const seen = new Set();
    lists.forEach(list => list.forEach(conv => {
        if (!conv || seen.has(conv)) return;
        seen.add(conv);
        const cont = conv.choice && conv.choice.continueBranch;
        if (!cont) return;
        delete conv.choice.continueBranch;
        const contLines = branchLines(cont);
        if (!contLines || contLines.length === 0) return;

        conv.choice.options.forEach(opt => {
            if (!opt.targetBranch) {
                opt.targetBranch = cont;
                return;
            }
            if (opt.targetBranch === cont) return;
            const own = branchLines(opt.targetBranch);
            if (!own) return;
            const last = own[own.length - 1];
            if (last && last.hasChoice) return;
            const key = `${opt.targetBranch}__then__${cont}`;
            if (!result[key]) result[key] = { choiceId: key, responses: [...own, ...contLines] };
            opt.targetBranch = key;
        });
    }));
    return result;
}

module.exports = { OPTION_AUDIENCES, normalizeAudiences, audiencesForClient, expandContinuations };
