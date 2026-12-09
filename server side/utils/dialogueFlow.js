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
//
// 3. Переход ветки (conversation_branches.next_branch): после последней реплики ветка идёт дальше
//    в другую ветку. Так несколько нод сводятся в одну (связь в студии к ноде, у которой уже есть
//    родитель). Разворачивается тоже здесь: ветка = свои реплики + реплики ветки перехода (по цепочке).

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

// jumps — { branchId: nextBranchId }, mainKey — ветка, лежащая в result.conversations.
// Ветка, которая кончается выбором, перехода не получает; цикл обрывается на повторе.
function expandJumps(result, jumps, mainKey = 'main') {
    if (!jumps || Object.keys(jumps).length === 0) return result;
    const own = key => (key === mainKey ? result.conversations
        : (result[key] && Array.isArray(result[key].responses) ? result[key].responses : null));
    const memo = new Map();
    const full = (key, stack) => {
        if (memo.has(key)) return memo.get(key);
        const lines = own(key) || [];
        const next = jumps[key];
        const last = lines[lines.length - 1];
        let out = lines;
        if (next && next !== key && !stack.has(next) && own(next) && !(last && last.hasChoice)) {
            stack.add(key);
            out = [...lines, ...full(next, stack)];
            stack.delete(key);
        }
        memo.set(key, out);
        return out;
    };
    const keys = [mainKey, ...Object.keys(result).filter(k => k !== 'conversations' && own(k))];
    const resolved = keys.filter(k => own(k)).map(k => [k, full(k, new Set())]);
    resolved.forEach(([key, lines]) => {
        if (key === mainKey) result.conversations = lines;
        else result[key] = { ...result[key], responses: lines };
    });
    return result;
}

// Строки conversation_branches → { branchId: nextBranchId }.
function jumpsFromBranches(rows) {
    const map = {};
    (rows || []).forEach(r => { if (r.next_branch) map[r.branch_id] = r.next_branch; });
    return map;
}

module.exports = { OPTION_AUDIENCES, normalizeAudiences, audiencesForClient, expandContinuations, expandJumps, jumpsFromBranches };
