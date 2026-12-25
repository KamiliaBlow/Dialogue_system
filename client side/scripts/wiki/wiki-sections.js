// Разделы вики: названия, подписи полей и значки. Ключи совпадают с сервером (routes/wiki.js, SECTIONS).

const icon = paths => `<svg class="wiki-icon" viewBox="0 0 24 24" aria-hidden="true">${paths.map(d => `<path pathLength="1" d="${d}"/>`).join('')}</svg>`;

export const SECTIONS = [
    {
        id: 'homebrew',
        title: 'HB-модули',
        lead: 'Самодельные модули для COMP/CON, допущенные на игры. Скачайте .lcp и добавьте его в свой COMP/CON.',
        empty: 'Модулей пока нет.',
        add: 'Добавить модуль',
        fields: { subtitle: 'Кратко', category: 'Категория' },
        icon: icon(['M12 2.5 20.5 7.2v9.6L12 21.5 3.5 16.8V7.2Z', 'M3.5 7.2 12 12l8.5-4.8', 'M12 12v9.5'])
    },
    {
        id: 'rules',
        title: 'Правила стола',
        lead: 'Чем игры за этим столом отличаются от книги правил.',
        empty: 'Своих правил пока нет.',
        add: 'Добавить правило',
        fields: { subtitle: 'Суть одной строкой', category: 'Категория' },
        icon: icon(['M5 3h10l4 4v14H5Z', 'M15 3v4h4', 'M8.5 12h7M8.5 16h7'])
    },
    {
        // Темы, внутри тем — страницы (entry.parentId). Категорий нет: их заменяют темы.
        id: 'lore',
        title: 'Лор',
        lead: 'История, миры и силы сеттинга, собранные по темам.',
        empty: 'Тем пока нет.',
        add: 'Добавить тему',
        fields: { subtitle: 'Кратко' },
        icon: icon(['M12 6.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11Z', 'M7.2 14.8C3.6 17.2 1.8 19 2.5 19.8c1 1.2 6-1.8 11.2-6.3S22 5.2 21.3 4.3c-.6-.8-3 .2-6.2 2.5'])
    },
    {
        id: 'terms',
        title: 'Понятия',
        lead: 'Словарь сеттинга: что здесь значат слова.',
        empty: 'Словарь пока пуст.',
        add: 'Добавить понятие',
        fields: { subtitle: 'Определение', category: 'Категория' },
        icon: icon(['M4 5.5c3-1.6 5.5-1.6 8 0 2.5-1.6 5-1.6 8 0v13c-3-1.6-5.5-1.6-8 0-2.5-1.6-5-1.6-8 0Z', 'M12 5.5v13'])
    },
    {
        id: 'characters',
        title: 'Персонажи',
        lead: 'Ключевые лица сеттинга.',
        empty: 'Персонажей пока нет.',
        add: 'Добавить персонажа',
        fields: { subtitle: 'Роль', category: 'Фракция' },
        icon: icon(['M12 3 18 6v6c0 4-2.5 7-6 9-3.5-2-6-5-6-9V6Z', 'M8.5 11h7'])
    }
];

export const sectionById = id => SECTIONS.find(s => s.id === id);

// Состав .lcp: [название группы, 1, 2–4, 5+]. Порядок и ключи — как на сервере (utils/lcp.js).
const CONTENT_KINDS = {
    frames: ['Мехи', 'мех', 'меха', 'мехов'],
    weapons: ['Орудия', 'орудие', 'орудия', 'орудий'],
    systems: ['Системы', 'система', 'системы', 'систем'],
    mods: ['Модификации орудий', 'модификация', 'модификации', 'модификаций'],
    talents: ['Таланты', 'талант', 'таланта', 'талантов'],
    core_bonuses: ['Основные бонусы', 'основной бонус', 'основных бонуса', 'основных бонусов'],
    pilot_gear: ['Снаряжение пилота', 'предмет пилота', 'предмета пилота', 'предметов пилота'],
    manufacturers: ['Производители', 'производитель', 'производителя', 'производителей'],
    backgrounds: ['Предыстории', 'предыстория', 'предыстории', 'предысторий'],
    skills: ['Навыки', 'навык', 'навыка', 'навыков'],
    bonds: ['Узы', 'узы', 'узы', 'уз'],
    reserves: ['Резервы', 'резерв', 'резерва', 'резервов'],
    npc_classes: ['Классы НПЦ', 'класс НПЦ', 'класса НПЦ', 'классов НПЦ'],
    npc_templates: ['Шаблоны НПЦ', 'шаблон НПЦ', 'шаблона НПЦ', 'шаблонов НПЦ'],
    npc_features: ['Особенности НПЦ', 'особенность НПЦ', 'особенности НПЦ', 'особенностей НПЦ'],
    statuses: ['Статусы', 'статус', 'статуса', 'статусов'],
    environments: ['Окружения', 'окружение', 'окружения', 'окружений'],
    sitreps: ['Ситрепы', 'ситреп', 'ситрепа', 'ситрепов'],
    tags: ['Теги', 'тег', 'тега', 'тегов']
};
// Служебное содержимое: в коротком описании модуля не упоминаем.
const MINOR_KINDS = new Set(['tags', 'manufacturers', 'npc_features']);

export function plural(n, one, few, many) {
    const tens = n % 100;
    const units = n % 10;
    if (tens > 10 && tens < 20) return many;
    if (units === 1) return one;
    return units > 1 && units < 5 ? few : many;
}

export const kindTitle = kind => CONTENT_KINDS[kind]?.[0] || kind;

export function contentsSummary(contents, limit = 4) {
    const known = (contents || []).filter(c => CONTENT_KINDS[c.kind]);
    const main = known.filter(c => !MINOR_KINDS.has(c.kind));
    return (main.length ? main : known).slice(0, limit)
        .map(c => `${c.count} ${plural(c.count, ...CONTENT_KINDS[c.kind].slice(1))}`).join(', ');
}

export function fileSize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
    return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
}
