// Разметка текста вики: небольшое подмножество Markdown и ссылки между записями.
//
//   ## Заголовок   **жирный**   *курсив*   ~~зачёркнутый~~   `моно`   > цитата   ---
//   - список, 1. список (вложенность — отступом), | таблица | таблица |
//   [текст](https://…)   [[Название записи]]   [[Название записи|текст в нужном падеже]]
//   ![Подпись](wiki_….png) отдельной строкой — картинка с подписью; {слева} или {справа} в конце — в обтекании
//
// Любой текст экранируется, адреса — только http(s): вставить свой HTML нельзя.
// Картинки — только загруженные в вики (имя файла выдаёт сервер), чужие адреса не подставить.
import { escapeHtml, escapeAttr } from '../escape-utils.js';

const INLINE = /`([^`\n]+)`|\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*(.+?)\*\*|(?<![\p{L}\d*])\*(\S(?:.*?\S)?)\*(?![\p{L}\d*])|~~(.+?)~~/gu;
const FIGURE = /^\s*!\[(.*)\]\((wiki_[a-f0-9]{32}\.(?:jpe?g|png|gif|webp))\)\s*(?:\{(слева|справа)\})?\s*$/;
const LIST_ITEM = /^(\s*)(?:([-•*])|(\d+)[.)])\s+(.*)$/;

// Одинаковый вид для поиска и ссылок: регистр, ё/е и лишние пробелы не важны.
export const normalize = text => String(text ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

// link(title, label) → HTML ссылки на запись; решает страница: запись есть, нет или её можно создать.
function inline(text, link) {
    let html = '';
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
        html += escapeHtml(text.slice(last, m.index));
        last = m.index + m[0].length;
        if (m[1] !== undefined) html += `<code>${escapeHtml(m[1])}</code>`;
        else if (m[2] !== undefined) html += link(m[2].trim(), (m[3] ?? m[2]).trim());
        else if (m[4] !== undefined) html += `<a href="${escapeAttr(m[5])}" target="_blank" rel="noopener noreferrer">${inline(m[4], link)}</a>`;
        else if (m[6] !== undefined) html += `<strong>${inline(m[6], link)}</strong>`;
        else if (m[7] !== undefined) html += `<em>${inline(m[7], link)}</em>`;
        else html += `<s>${inline(m[8], link)}</s>`;
    }
    return html + escapeHtml(text.slice(last));
}

function list(items, link) {
    const base = items[0].indent;
    const tag = items[0].ordered ? 'ol' : 'ul';
    const start = items[0].ordered && items[0].number !== 1 ? ` start="${items[0].number}"` : '';
    let html = '';
    for (let i = 0; i < items.length;) {
        let end = i + 1;
        while (end < items.length && items[end].indent > base) end++;
        const nested = items.slice(i + 1, end);
        html += `<li>${inline(items[i].text, link)}${nested.length ? list(nested, link) : ''}</li>`;
        i = end;
    }
    return `<${tag}${start}>${html}</${tag}>`;
}

function table(lines, link) {
    const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(c.trim(), link));
    const hasHead = lines.length > 1 && /^\s*\|[\s:|-]+\|?\s*$/.test(lines[1]);
    const row = (line, tag) => `<tr>${cells(line).map(c => `<${tag}>${c}</${tag}>`).join('')}</tr>`;
    const head = hasHead ? `<thead>${row(lines[0], 'th')}</thead>` : '';
    const body = lines.slice(hasHead ? 2 : 0).map(l => row(l, 'td')).join('');
    return `<div class="wiki-table"><table>${head}<tbody>${body}</tbody></table></div>`;
}

// Подпись нумерует CSS («Рис. 1.»): счёт идёт по порядку картинок с подписями в записи.
function figure([, caption, file, side], link, images) {
    const src = escapeAttr(images + file);
    const text = caption.trim();
    const className = side ? ` class="is-${side === 'слева' ? 'left' : 'right'}"` : '';
    return `<figure${className}><a href="${src}" target="_blank" rel="noopener" title="Открыть в полном размере"><img src="${src}" alt="${escapeAttr(plainText(text))}"></a>${
        text ? `<figcaption>${inline(text, link)}</figcaption>` : ''}</figure>`;
}

// images — адрес папки с картинками вики.
export function renderMarkup(text, link, images) {
    const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    const take = test => {
        const from = i;
        while (i < lines.length && test(lines[i])) i++;
        return lines.slice(from, i);
    };
    const special = line => !line.trim() || /^#{1,4}\s/.test(line) || /^\s*-{3,}\s*$/.test(line)
        || /^>/.test(line) || /^\s*\|/.test(line) || LIST_ITEM.test(line) || FIGURE.test(line);

    while (i < lines.length) {
        const line = lines[i];
        const heading = /^(#{1,4})\s+(.*)$/.exec(line);
        const picture = FIGURE.exec(line);
        if (!line.trim()) i++;
        else if (heading) {
            const level = Math.max(2, heading[1].length);          // h1 — название записи
            out.push(`<h${level}>${inline(heading[2].trim(), link)}</h${level}>`);
            i++;
        } else if (picture) { out.push(figure(picture, link, images)); i++; }
        else if (/^\s*-{3,}\s*$/.test(line)) { out.push('<hr>'); i++; }
        else if (/^>/.test(line)) out.push(`<blockquote>${renderMarkup(take(l => /^>/.test(l)).map(l => l.replace(/^>\s?/, '')).join('\n'), link, images)}</blockquote>`);
        else if (/^\s*\|/.test(line)) out.push(table(take(l => /^\s*\|/.test(l)), link));
        else if (LIST_ITEM.test(line)) {
            const items = take(l => LIST_ITEM.test(l)).map(l => {
                const m = LIST_ITEM.exec(l);
                return { indent: m[1].replace(/\t/g, '    ').length, ordered: m[3] !== undefined, number: Number(m[3]), text: m[4] };
            });
            // Маркеры и номера вперемешку на одном уровне — это разные списки.
            for (let from = 0; from < items.length;) {
                let end = from + 1;
                while (end < items.length && (items[end].indent > items[from].indent || items[end].ordered === items[from].ordered)) end++;
                out.push(list(items.slice(from, end), link));
                from = end;
            }
        } else {
            const first = i++;
            while (i < lines.length && !special(lines[i])) i++;
            out.push(`<p>${lines.slice(first, i).map(l => inline(l.trim(), link)).join('<br>')}</p>`);
        }
    }
    return out.join('\n');
}

// Названия записей, на которые ссылается текст.
export const linkedTitles = text => [...String(text ?? '').matchAll(/\[\[([^\]|\n]+)/g)].map(m => normalize(m[1]));

// Текст без разметки — для поиска и коротких описаний.
export const plainText = text => String(text ?? '')
    .replace(new RegExp(FIGURE, 'gm'), '$1')
    .replace(/\[\[(?:[^\]|\n]+\|)?([^\]\n]+)\]\]/g, '$1')
    .replace(/\[([^\]\n]+)\]\(https?:[^)]+\)/g, '$1')
    .replace(/^\s*(?:#{1,4}|>|[-•*]|\d+[.)])\s+/gm, '')
    .replace(/\*\*|~~|`|^\s*-{3,}\s*$/gm, '')
    .replace(/[\s|]+/g, ' ')
    .trim();
