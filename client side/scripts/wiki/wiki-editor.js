// Правка записи вики (только админ): поля раздела, .lcp с автозаполнением, картинка, текст с просмотром.
import api from '../admin/admin-api.js';
import { toast, withBusy } from '../admin/admin-shell.js';
import { escapeHtml as esc, escapeAttr as attr } from '../escape-utils.js';
import { SECTIONS, sectionById, contentsSummary, fileSize } from './wiki-sections.js';

// Кнопки разметки: оборачивают выделенное или ставят маркер в начало строк.
const TOOLS = [
    { label: 'Ж', title: 'Жирный', wrap: ['**', '**'], sample: 'текст' },
    { label: 'К', title: 'Курсив', wrap: ['*', '*'], sample: 'текст' },
    { label: 'Заголовок', prefix: '## ' },
    { label: 'Список', prefix: '- ' },
    { label: 'Цитата', prefix: '> ' },
    { label: 'Таблица', block: '| Столбец | Столбец |\n|---|---|\n| … | … |\n' },
    { label: '[[Ссылка]]', title: 'Ссылка на другую запись вики. Свой текст — после черты: [[Омни-сеть|в омни-сети]]', wrap: ['[[', ']]'], sample: 'Название записи' },
    { label: 'Картинка', title: 'Вставить картинку с подписью под строкой, где стоит курсор', picture: true }
];
const CAPTION = 'Подпись';
const HAS_IMAGE = ['homebrew', 'lore', 'characters'];
const IMAGE_HINTS = {
    homebrew: 'Обложка модуля.',
    lore: 'Широкая обложка над текстом.',
    characters: 'Своя картинка вместо портрета из каталога.'
};

// Описание в манифесте бывает с HTML: берём только текст. DOMParser скрипты не выполняет.
function htmlToText(html) {
    const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>|<\/p>/gi, '\n'), 'text/html');
    doc.querySelectorAll('script, style').forEach(el => el.remove());
    return doc.body.textContent.replace(/\n{3,}/g, '\n\n').trim();
}

export default class WikiEditor {
    constructor(root, options) {
        this.root = root;
        this.options = options;
        this.alive = true;
        const e = options.entry;
        this.data = {
            section: options.section, title: e?.title || options.title || '', subtitle: e?.subtitle || '', category: e?.category || '',
            author: e?.author || '', version: e?.version || '', body: e?.body || '', image: e?.image || '',
            characterId: e?.characterId || null, parentId: e ? e.parentId : options.parentId || null, sortOrder: e?.sortOrder || 0, isPublished: e ? e.isPublished : true
        };
        if (!e) this.data.sortOrder = this.nextOrder();
        this.file = e?.file || null;       // { name, size, contents }
        this.uploads = 0;                  // пока файл грузится, сохранять нельзя
        this.saved = JSON.stringify(this.data);
        this.render();
    }

    themes() { return this.options.entries.filter(e => e.section === 'lore' && !e.parentId && e.id !== this.options.entry?.id); }
    hasPages() { return !!this.options.entry && this.options.entries.some(e => e.parentId === this.options.entry.id); }
    // Новая тема или страница встаёт в конец своего списка.
    nextOrder() {
        const { section, parentId } = this.data;
        if (section !== 'lore') return 0;
        const orders = this.options.entries.filter(e => e.section === 'lore' && e.parentId === parentId).map(e => e.sortOrder);
        return Math.max(0, ...orders) + 1;
    }
    heading() {
        const isNew = !this.options.entry;
        if (this.data.section !== 'lore') return isNew ? 'Новая запись' : 'Правка записи';
        if (this.data.parentId) return isNew ? 'Новая страница' : 'Правка страницы';
        return isNew ? 'Новая тема' : 'Правка темы';
    }

    isDirty() { return this.alive && JSON.stringify(this.data) !== this.saved; }
    destroy() { this.alive = false; }
    $(selector) { return this.root.querySelector(selector); }

    render() {
        const d = this.data;
        const s = sectionById(d.section);
        const categories = [...new Set(this.options.entries.filter(e => e.section === d.section).map(e => e.category).filter(Boolean))];
        const field = (name, label, max, extra = '') => `<label class="wiki-field field-${name}"><span>${label}</span>
            <input type="text" class="form-input" name="${name}" maxlength="${max}" value="${attr(d[name])}" ${extra}></label>`;
        this.root.innerHTML = `
            <form class="wiki-form" novalidate>
                <header class="wiki-head"><div><h1>${this.heading()}</h1></div></header>
                ${d.section === 'homebrew' ? '<div class="wiki-drop" data-drop="lcp"></div>' : ''}
                <div class="wiki-fields">
                    ${field('title', 'Название', 160, 'required')}
                    <label class="wiki-field"><span>Раздел</span><select class="form-input" name="section">
                        ${SECTIONS.map(x => `<option value="${x.id}"${x.id === d.section ? ' selected' : ''}>${x.title}</option>`).join('')}</select></label>
                    ${field('subtitle', s.fields.subtitle, 300)}
                    ${s.fields.category ? field('category', s.fields.category, 80, 'list="wiki-categories"') : ''}
                    ${d.section === 'lore' ? `<label class="wiki-field"><span>Где находится</span><select class="form-input" name="parentId">
                        <option value="">Самостоятельная тема</option>
                        ${this.hasPages() ? '' : this.themes().map(t => `<option value="${t.id}"${t.id === d.parentId ? ' selected' : ''}>Страница темы «${esc(t.title)}»</option>`).join('')}</select></label>
                    <label class="wiki-field"><span>Место по порядку</span><input type="number" class="form-input" name="sortOrder" min="0" max="9999" step="1" value="${d.sortOrder}"></label>` : ''}
                    ${d.section === 'homebrew' ? field('author', 'Автор', 120) + field('version', 'Версия', 40) : ''}
                    ${d.section === 'characters' ? '<label class="wiki-field"><span>Портрет из каталога студии</span><select class="form-input" name="characterId"><option value="">Не брать</option></select></label>' : ''}
                </div>
                <datalist id="wiki-categories">${categories.map(c => `<option value="${attr(c)}">`).join('')}</datalist>
                ${HAS_IMAGE.includes(d.section) ? '<div class="wiki-drop" data-drop="image"></div>' : ''}
                <div class="wiki-write">
                    <div class="wiki-write-pane">
                        <div class="wiki-tools" role="toolbar" aria-label="Разметка текста">${TOOLS.map((t, i) =>
                            `<button type="button" class="chip" data-tool="${i}"${t.title ? ` title="${attr(t.title)}"` : ''}>${esc(t.label)}</button>`).join('')}</div>
                        <textarea class="form-textarea" name="body" maxlength="60000" aria-label="Текст записи" placeholder="Текст записи">${esc(d.body)}</textarea>
                        <input type="file" accept=".jpg,.jpeg,.png,.gif,.webp" multiple hidden data-pictures>
                        <p class="wiki-write-hint">Картинки можно перетащить в текст или вставить через Ctrl+V. Чтобы текст обтекал картинку, допишите в конце её строки {слева} или {справа}.</p>
                    </div>
                    <div class="wiki-preview"><span class="wiki-preview-label">Просмотр</span><div class="wiki-text"></div></div>
                </div>
                <div class="wiki-form-foot">
                    <label class="wiki-check"><input type="checkbox" name="isPublished"${d.isPublished ? ' checked' : ''}><span>Видна игрокам</span></label>
                    <p class="wiki-form-error" role="alert"></p>
                    <div class="wiki-actions">
                        <button type="button" class="key" data-cancel><span>Отмена</span></button>
                        <button type="submit" class="key key-main" data-save><span>Сохранить</span></button>
                    </div>
                </div>
            </form>`;
        this.renderFile();
        this.renderImage();
        this.renderPreview();
        this.bind();
        if (d.section === 'characters') this.loadCharacters();
        if (!d.title) this.$('[name="title"]').focus({ preventScroll: true });
    }

    bind() {
        const form = this.$('.wiki-form');
        form.addEventListener('input', e => {
            const { name, type, value, checked } = e.target;
            if (!name || name === 'section') return;
            if (name === 'characterId') this.data.characterId = value ? Number(value) : null;
            else if (name === 'sortOrder') this.data.sortOrder = Number(value) || 0;
            else if (name === 'parentId') {
                this.data.parentId = value ? Number(value) : null;
                this.data.sortOrder = this.nextOrder();
                this.$('[name="sortOrder"]').value = this.data.sortOrder;
                this.$('h1').textContent = this.heading();
            } else this.data[name] = type === 'checkbox' ? checked : value;
            if (name === 'body') {
                clearTimeout(this.previewTimer);
                this.previewTimer = setTimeout(() => this.renderPreview(), 150);
            }
        });
        // Другой раздел — другие поля; введённое сохраняется.
        this.$('[name="section"]').addEventListener('change', e => { this.data.section = e.target.value; this.data.sortOrder = this.nextOrder(); this.render(); });
        form.addEventListener('submit', e => { e.preventDefault(); this.save(); });
        form.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') { e.preventDefault(); this.save(); }
        });
        this.$('[data-cancel]').addEventListener('click', () => this.options.onCancel());
        this.$('.wiki-tools').addEventListener('click', e => {
            const button = e.target.closest('[data-tool]');
            if (!button) return;
            const tool = TOOLS[button.dataset.tool];
            if (tool.picture) this.$('[data-pictures]').click();
            else this.applyTool(tool);
        });
        // Картинки в текст: кнопкой, перетаскиванием и из буфера обмена.
        const pane = this.$('.wiki-write-pane');
        const area = this.$('[name="body"]');
        const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
        this.$('[data-pictures]').addEventListener('change', e => { this.insertPictures([...e.target.files]); e.target.value = ''; });
        area.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); pane.classList.add('is-over'); } });
        area.addEventListener('dragleave', () => pane.classList.remove('is-over'));
        area.addEventListener('drop', e => {
            pane.classList.remove('is-over');
            if (!hasFiles(e)) return;                // перетаскивают текст — пусть работает как обычно
            e.preventDefault();
            this.insertPictures([...e.dataTransfer.files]);
        });
        area.addEventListener('paste', e => {
            // Word и таблицы кладут в буфер и текст, и его снимок: тогда нужен текст.
            const files = [...e.clipboardData.files];
            if (!files.length || e.clipboardData.getData('text/plain')) return;
            e.preventDefault();
            this.insertPictures(files);
        });
        form.querySelectorAll('.wiki-drop').forEach(zone => {
            const take = file => file && (zone.dataset.drop === 'lcp' ? this.uploadLcp(file) : this.uploadImage(file));
            zone.addEventListener('change', e => { if (e.target.type === 'file') take(e.target.files[0]); });
            zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('is-over'); });
            zone.addEventListener('dragleave', () => zone.classList.remove('is-over'));
            zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('is-over'); take(e.dataTransfer.files[0]); });
            zone.addEventListener('click', e => { if (e.target.closest('[data-clear]')) this.clear(zone.dataset.drop); });
        });
    }

    // ---------- текст ----------
    applyTool(tool) {
        const area = this.$('[name="body"]');
        const { selectionStart: from, selectionEnd: to, value } = area;
        let start = from;
        let text;
        let select;
        if (tool.wrap) {
            const inner = value.slice(from, to) || tool.sample;
            text = tool.wrap[0] + inner + tool.wrap[1];
            select = [from + tool.wrap[0].length, from + tool.wrap[0].length + inner.length];
        } else if (tool.prefix) {
            start = value.lastIndexOf('\n', from - 1) + 1;
            text = value.slice(start, to).split('\n').map(l => tool.prefix + l).join('\n');
            select = [start + text.length, start + text.length];
        } else {
            text = `${from && value[from - 1] !== '\n' ? '\n' : ''}${tool.block}`;
            select = [from + text.length, from + text.length];
        }
        this.replaceText(start, to, text, select);
    }
    replaceText(start, to, text, select) {
        const area = this.$('[name="body"]');
        area.focus();
        area.setSelectionRange(start, to);
        // execCommand сохраняет историю Ctrl+Z; если его нет — обычная вставка.
        if (!document.execCommand('insertText', false, text)) {
            area.setRangeText(text, start, to, 'end');
            area.dispatchEvent(new Event('input', { bubbles: true }));
        }
        area.setSelectionRange(...select);
    }
    // Каждая картинка — отдельным абзацем после строки с курсором; подпись первой сразу выделена.
    async insertPictures(files) {
        const names = [];
        for (const file of files) {
            const result = await this.upload(this.$('.wiki-write-pane'), () => api.wiki.uploadImage(file));
            if (result) names.push(result.path.split('/').pop());
        }
        if (!names.length || !this.alive) return;
        const { value, selectionEnd } = this.$('[name="body"]');
        const lineEnd = value.indexOf('\n', selectionEnd);
        const at = lineEnd < 0 ? value.length : lineEnd;
        const before = value.slice(0, at);
        const lead = !before.trim() || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
        const tail = value.slice(at);
        const text = lead + names.map(name => `![${CAPTION}](${name})`).join('\n\n') + (tail.startsWith('\n\n') ? '' : tail ? '\n' : '\n\n');
        const caption = at + lead.length + 2;
        this.replaceText(at, at, text, [caption, caption + CAPTION.length]);
    }
    renderPreview() {
        if (!this.alive) return;
        this.$('.wiki-preview .wiki-text').innerHTML = this.options.preview(this.data.body) || '<p class="wiki-empty">Здесь появится текст записи.</p>';
    }

    // ---------- файлы ----------
    renderFile() {
        const zone = this.$('[data-drop="lcp"]');
        if (!zone) return;
        const f = this.file;
        const contents = contentsSummary(f?.contents, 6);
        zone.innerHTML = `
            <div class="drop-text">${f ? `<b>${esc(f.name)}</b><span>${fileSize(f.size)}${contents ? `, ${contents}` : ''}</span>`
                : '<b>Файл модуля</b><span>Перетащите .lcp сюда. Название, автор, версия и описание заполнятся из него.</span>'}</div>
            <label class="key${f ? '' : ' key-main'}"><input type="file" accept=".lcp"><span>${f ? 'Заменить' : 'Выбрать .lcp'}</span></label>
            ${f ? '<button type="button" class="key key-danger" data-clear><span>Убрать</span></button>' : ''}`;
    }
    renderImage() {
        const zone = this.$('[data-drop="image"]');
        if (!zone) return;
        const { image, section } = this.data;
        const hint = `${IMAGE_HINTS[section]} jpg, png, gif или webp до 8 МБ.`;
        zone.innerHTML = `
            ${image ? `<img src="${attr(this.options.server + image)}" alt="">` : ''}
            <div class="drop-text"><b>Картинка</b><span>${hint}</span></div>
            <label class="key"><input type="file" accept=".jpg,.jpeg,.png,.gif,.webp"><span>${image ? 'Заменить' : 'Выбрать'}</span></label>
            ${image ? '<button type="button" class="key key-danger" data-clear><span>Убрать</span></button>' : ''}`;
    }
    clear(kind) {
        if (kind === 'lcp') { this.file = null; this.data.fileKey = ''; this.renderFile(); }
        else { this.data.image = ''; this.renderImage(); }
    }

    async upload(zone, task) {
        zone.classList.add('is-busy');
        this.uploads++;
        try {
            const result = await task();
            return this.alive ? result : null;
        } catch (error) {
            if (this.alive) toast(error.message, 'error');
            return null;
        } finally {
            this.uploads--;
            zone.classList.remove('is-busy');
        }
    }
    async uploadLcp(file) {
        const result = await this.upload(this.$('[data-drop="lcp"]'), () => api.wiki.uploadLcp(file));
        if (!result) return this.alive && this.renderFile();
        const { lcp } = result;
        this.file = { name: result.fileName, size: result.size, contents: lcp.contents };
        this.data.fileKey = result.fileKey;
        this.data.fileName = result.fileName;
        // Версия — всегда из нового файла; остальное — только в пустые поля, чтобы не затереть написанное.
        if (lcp.version) this.data.version = lcp.version;
        this.data.title ||= lcp.name;
        this.data.author ||= lcp.author;
        if (!this.data.body.trim()) this.data.body = [htmlToText(lcp.description), lcp.website && `[Страница модуля](${lcp.website})`].filter(Boolean).join('\n\n');
        this.render();
        toast('Модуль прочитан, поля заполнены', 'success');
    }
    async uploadImage(file) {
        const result = await this.upload(this.$('[data-drop="image"]'), () => api.wiki.uploadImage(file));
        if (result) this.data.image = result.path;
        if (this.alive) this.renderImage();
    }

    async loadCharacters() {
        try {
            const data = await api.characters.list();
            const select = this.alive && this.$('[name="characterId"]');
            if (!select) return;
            (data.characters || []).forEach(c => select.add(new Option(c.name, c.id, false, c.id === this.data.characterId)));
        } catch (error) {
            toast(`Каталог персонажей не загрузился: ${error.message}`, 'error');
        }
    }

    // ---------- сохранение ----------
    async save() {
        const errorBox = this.$('.wiki-form-error');
        const fail = message => { errorBox.textContent = message; };
        fail('');
        if (this.uploads) return fail('Дождитесь загрузки файла.');
        if (!this.data.title.trim()) {
            this.$('[name="title"]').focus();
            return fail('Укажите название.');
        }
        const button = this.$('[data-save]');
        if (button.disabled) return;
        await withBusy(button, async () => {
            try {
                const { entry } = this.options;
                // Раздел могли сменить на тот, где картинки или категории нет.
                const { section, image, category } = this.data;
                const data = { ...this.data, image: HAS_IMAGE.includes(section) ? image : '', category: sectionById(section).fields.category ? category : '' };
                const result = entry ? await api.wiki.update(entry.id, data) : await api.wiki.create(data);
                if (!this.alive) return;
                this.saved = JSON.stringify(this.data);
                this.options.onSaved(result.entry);
            } catch (error) {
                fail(`Не сохранилось: ${error.message}`);
            }
        });
    }
}
