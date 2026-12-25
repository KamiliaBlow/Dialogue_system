// Вики сеттинга (wiki.html): разделы, записи, поиск. Правка записей — wiki-editor.js.
//
// Адреса: #homebrew (раздел), #homebrew/12 (запись), #edit/12, #new/terms, #new/lore/7 (страница темы 7).
// Все записи приходят одним запросом, дальше страница работает без сервера: поиск, ссылки [[…]],
// «Упоминается в» считаются на месте.
import AppConfig from '../config.js';
import api from '../admin/admin-api.js';
import { renderHeader, toast } from '../admin/admin-shell.js';
import { applyAdminTheme } from '../admin-theme.js';
import { escapeHtml as esc, escapeAttr as attr } from '../escape-utils.js';
import { clickSound } from '../ui-sound.js';
import { applyPortrait, watchFrame } from '../portrait-frame.js';
import { SECTIONS, sectionById, contentsSummary, kindTitle, fileSize, plural } from './wiki-sections.js';
import { renderMarkup, linkedTitles, plainText, normalize } from './wiki-markup.js';
import WikiEditor from './wiki-editor.js';

const SERVER = AppConfig.API_URL.replace(/\/api$/, '');
const PLAYER_PAGES = [
    { id: 'wiki', href: 'wiki.html', label: 'Вики' },
    { id: 'dossier', href: 'pilot_profile.html', label: 'Досье' },
    { id: 'terminal', href: 'index.html', label: 'Терминал' }
];

const $ = id => document.getElementById(id);
const view = $('wiki-view');
const nav = $('wiki-nav');
const search = $('wiki-search');

const wiki = {
    entries: [],
    byTitle: new Map(),
    isAdmin: false,
    enabled: false,
    route: { mode: 'section', section: SECTIONS[0].id, id: null },
    category: {},              // выбранная категория по разделам
    editor: null,
    draftTitle: '',            // название для новой записи из ссылки на несуществующую
    unwatch: [],

    async init() {
        if (window.UiScale) UiScale.init();
        let data;
        try {
            data = await api.wiki.list();
        } catch (error) {
            if (error.status === 401) { window.location.href = 'login.html'; return; }
            renderHeader($('wiki-header'), 'wiki', 'ВИКИ', PLAYER_PAGES);
            applyAdminTheme();
            this.showUnavailable(error);
            return;
        }
        this.isAdmin = data.isAdmin;
        this.enabled = data.enabled;
        this.setEntries(data.entries);
        renderHeader($('wiki-header'), 'wiki', 'ВИКИ', this.isAdmin ? undefined : PLAYER_PAGES);
        applyAdminTheme();
        this.renderNotice();
        $('wiki-layout').hidden = false;
        this.bind();
        this.applyHash();
    },

    showUnavailable(error) {
        const off = error.status === 403;
        const box = $('wiki-notice');
        box.hidden = false;
        box.classList.add('is-block');
        box.innerHTML = `<h1>${off ? 'Вики выключена' : 'Вики не загрузилась'}</h1>
            <p>${off ? 'Мастер пока не открыл этот раздел.' : esc(error.message)}</p>
            <div class="wiki-actions">${off ? '' : '<button type="button" class="key key-main" data-retry><span>Повторить</span></button>'}
            <a class="key" href="index.html"><span>В терминал</span></a></div>`;
        box.querySelector('[data-retry]')?.addEventListener('click', () => location.reload());
    },

    renderNotice() {
        const box = $('wiki-notice');
        box.hidden = !this.isAdmin || this.enabled;
        if (!box.hidden) box.innerHTML = 'Вики выключена: сейчас её видите только вы. Включить для игроков — <a href="admin.html#systems">Панель → Системы</a>.';
    },

    setEntries(entries) {
        this.entries = entries.slice().sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title, 'ru', { numeric: true }));
        this.byTitle = new Map();
        this.entries.forEach(e => {
            e.plain = plainText(e.body);
            // Строки для поиска считаются один раз: иначе каждое нажатие в поле поиска заново
            // нормализует полный текст всех записей. Поля записей после загрузки на месте не меняются —
            // правки приходят новыми объектами через setEntries.
            const names = (e.file?.contents || []).flatMap(c => c.names);
            e.searchAll = normalize([e.title, e.subtitle, e.category, e.author, e.plain, ...names].join(' '));
            e.titleNorm = normalize(e.title);
            e.plainLower = e.plain.toLowerCase().replace(/ё/g, 'е');
            // Имена модулей и персонажей могут совпасть с понятием — ссылка ведёт на понятие.
            const key = normalize(e.title);
            if (!this.byTitle.has(key) || e.section === 'terms') this.byTitle.set(key, e);
        });
    },
    inSection(id) { return this.entries.filter(e => e.section === id); },
    // Лор: темы и страницы темы — в порядке, который задал мастер.
    themes() { return this.inSection('lore').filter(e => !e.parentId); },
    pages(theme) { return this.entries.filter(e => e.parentId === theme.id); },
    entry(id) { return this.entries.find(e => e.id === Number(id)); },
    hashOf: e => `#${e.section}/${e.id}`,

    // ---------- адрес ----------
    parseHash() {
        const [head, id, parent] = location.hash.slice(1).split('/');
        if (this.isAdmin && head === 'edit' && this.entry(id)) return { mode: 'edit', section: this.entry(id).section, id: Number(id) };
        if (this.isAdmin && head === 'new' && sectionById(id)) return { mode: 'edit', section: id, id: null, parent: this.themes().find(t => t.id === Number(parent))?.id ?? null };
        if (sectionById(head)) {
            const entry = id && this.entry(id);
            return entry ? { mode: 'entry', section: entry.section, id: entry.id } : { mode: 'section', section: head, id: null };
        }
        const first = SECTIONS.find(s => this.inSection(s.id).length) || SECTIONS[0];
        return { mode: 'section', section: first.id, id: null };
    },

    // Уход со страницы правки с несохранённым текстом — только с согласия.
    mayLeave() {
        return !this.editor?.isDirty() || window.confirm('Запись не сохранена. Уйти и потерять изменения?');
    },
    go(hash) {
        if (location.hash === hash) this.applyHash();
        else location.hash = hash;
    },
    applyHash() {
        if (!this.mayLeave()) {
            history.replaceState(null, '', this.shownHash);
            return;
        }
        this.shownHash = location.hash;
        this.closeEditor();
        this.route = this.parseHash();
        search.value = '';
        this.render();
    },
    closeEditor() {
        this.editor?.destroy();
        this.editor = null;
    },

    // ---------- отрисовка ----------
    render() {
        this.hidePeek();
        this.unwatch.forEach(off => off());
        this.unwatch = [];
        this.renderNav();
        const { mode, id, section, parent } = this.route;
        if (mode === 'edit') this.renderEditor(section, id, parent);
        else if (mode === 'entry') this.renderEntry(this.entry(id));
        else this.renderSection(sectionById(section));
        this.enter();
    },

    // Появление содержимого: класс снимается, чтобы анимация сработала и в следующий раз.
    enter() {
        view.classList.remove('is-entering');
        void view.offsetWidth;
        view.classList.add('is-entering');
        view.querySelectorAll('.wiki-portrait[data-entry]').forEach(frame => {
            const portrait = this.entry(frame.dataset.entry)?.portrait;
            if (!portrait) return;
            applyPortrait(frame.firstElementChild, portrait);
            this.unwatch.push(watchFrame(frame.firstElementChild));
        });
        window.scrollTo({ top: 0 });
    },

    renderNav() {
        const { section, id, mode, parent } = this.route;
        const link = (e, className = '') => `<a href="${this.hashOf(e)}"${e.id === id ? ' aria-current="page"' : ''} class="${className}${e.isPublished ? '' : ' is-draft'}">${esc(e.title)}</a>`;
        // В лоре раскрыта только текущая тема.
        const theme = this.entry(id)?.parentId ?? id ?? parent;
        const lore = () => this.themes().map(t => link(t) + (t.id === theme ? this.pages(t).map(p => link(p, 'is-page')).join('') : '')).join('');
        const searching = !!search.value.trim();
        nav.innerHTML = SECTIONS.map(s => {
            const items = this.inSection(s.id);
            const active = !searching && s.id === section;
            const open = active && mode !== 'section' && items.length > 1;
            return `<div class="wiki-nav-group${active ? ' is-active' : ''}">
                <a class="nav-key" href="#${s.id}"${active && mode === 'section' ? ' aria-current="page"' : ''}>
                    ${s.icon}<span class="nav-key-label">${s.title}</span><span class="nav-key-count">${items.length}</span>
                </a>
                ${open ? `<div class="wiki-nav-list">${s.id === 'lore' ? lore() : items.map(e => link(e)).join('')}</div>` : ''}
            </div>`;
        }).join('');
        nav.querySelector('.wiki-nav-list [aria-current]')?.scrollIntoView({ block: 'nearest' });
    },

    draftMark(e) {
        if (!e.isPublished) return '<span class="wiki-draft">черновик</span>';
        return e.parentId && !this.entry(e.parentId)?.isPublished ? '<span class="wiki-draft">тема в черновиках</span>' : '';
    },

    image(e, className) {
        if (e.image) return `<div class="${className} has-image"><img src="${attr(SERVER + e.image)}" alt="" loading="lazy"></div>`;
        if (e.portrait) return `<div class="${className} wiki-portrait" data-entry="${e.id}"><div style="background-image:url(&quot;${attr(encodeURI(SERVER + e.portrait.image))}&quot;)"></div></div>`;
        return `<div class="${className} is-empty">${sectionById(e.section).icon}</div>`;
    },

    downloadKey(e, main = false) {
        if (!e.file) return '';
        return `<button type="button" class="key key-download${main ? ' key-main' : ''}" data-download="${e.id}" title="${attr(e.file.name)}">
            <svg class="wiki-icon" viewBox="0 0 24 24" aria-hidden="true"><path class="arrow-part" d="M12 4v10M7.5 10 12 14.5 16.5 10"/><path d="M5 19h14"/></svg>
            <span class="key-text">Скачать .lcp</span><small>${fileSize(e.file.size)}</small></button>`;
    },

    row(e) {
        const summary = e.subtitle || e.plain.slice(0, 220);
        const text = summary ? `<span class="row-text">${esc(summary)}</span>` : '';
        const title = `<span class="row-title">${esc(e.title)}${this.draftMark(e)}</span>`;
        if (e.section === 'homebrew') {
            const by = [e.version && `версия ${esc(e.version)}`, e.author && `автор ${esc(e.author)}`].filter(Boolean).join(', ');
            const contents = contentsSummary(e.file?.contents);
            return `<li class="wiki-row row-module"><a class="row-main" href="${this.hashOf(e)}">
                ${this.image(e, 'row-image')}<span class="row-body">${title}
                ${by ? `<span class="row-by">${by}</span>` : ''}${text}
                ${contents ? `<span class="row-contents">${contents}</span>` : ''}</span></a>${this.downloadKey(e)}</li>`;
        }
        if (e.section === 'characters') {
            return `<li class="wiki-card"><a href="${this.hashOf(e)}">${this.image(e, 'card-image')}
                <span class="card-body">${title}${text}${e.category ? `<span class="row-by">${esc(e.category)}</span>` : ''}</span></a></li>`;
        }
        if (e.section === 'lore' && !e.parentId) {
            const count = this.pages(e).length;
            return `<li class="wiki-row row-theme"><a class="row-main" href="${this.hashOf(e)}">
                ${this.image(e, 'row-image')}<span class="row-body">${title}${text}
                <span class="row-by">${count ? `${count} ${plural(count, 'страница', 'страницы', 'страниц')}` : 'Страниц пока нет'}</span></span></a></li>`;
        }
        return `<li class="wiki-row row-${e.section}"><a class="row-main" href="${this.hashOf(e)}">${title}${text}</a></li>`;
    },

    rows(section, items) {
        if (section === 'characters') return `<ul class="wiki-cards">${items.map(e => this.row(e)).join('')}</ul>`;
        if (section !== 'terms') return `<ul class="wiki-rows">${items.map(e => this.row(e)).join('')}</ul>`;
        // Словарь — по буквам.
        const letters = new Map();
        items.forEach(e => {
            const first = (e.title.match(/[\p{L}\d]/u)?.[0] || '#').toUpperCase().replace('Ё', 'Е');
            const letter = /\d/.test(first) ? '0–9' : first;
            letters.set(letter, [...(letters.get(letter) || []), e]);
        });
        return [...letters].map(([letter, list]) =>
            `<section class="wiki-letter"><h2>${esc(letter)}</h2><ul class="wiki-rows">${list.map(e => this.row(e)).join('')}</ul></section>`).join('');
    },

    renderSection(s) {
        const items = s.id === 'lore' ? this.themes() : this.inSection(s.id);
        const categories = [...new Set(items.map(e => e.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
        if (!categories.includes(this.category[s.id])) this.category[s.id] = '';
        const chosen = this.category[s.id];
        const shown = chosen ? items.filter(e => e.category === chosen) : items;
        const chips = categories.length > 1 ? `<div class="wiki-chips" role="group" aria-label="${s.fields.category}">
            ${['', ...categories].map(c => `<button type="button" class="chip" data-category="${attr(c)}" aria-pressed="${c === chosen}">${c ? esc(c) : 'Все'}</button>`).join('')}</div>` : '';
        view.innerHTML = `
            <header class="wiki-head">
                <div><h1>${s.title}</h1><p>${s.lead}</p></div>
                ${this.isAdmin ? `<a class="key key-main" href="#new/${s.id}"><span>${s.add}</span></a>` : ''}
            </header>
            ${chips}
            ${items.length ? this.rows(s.id, shown) : `<p class="wiki-empty">${s.empty}</p>`}`;
    },

    renderEntry(e) {
        const s = sectionById(e.section);
        const facts = [
            e.author && ['Автор', e.author],
            e.version && ['Версия', e.version],
            e.category && [s.fields.category, e.category],
            ['Обновлено', new Date(`${e.updatedAt.replace(' ', 'T')}Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })]
        ].filter(Boolean);
        const contents = (e.file?.contents || []).filter(c => c.names.length);
        const key = normalize(e.title);
        const mentions = this.entries.filter(x => x.id !== e.id && linkedTitles(x.body).includes(key));
        const theme = this.entry(e.parentId);
        const isTheme = e.section === 'lore' && !theme;
        const pages = isTheme ? this.pages(e) : [];
        const siblings = theme ? this.pages(theme) : [];
        const at = siblings.indexOf(e);
        const turn = (x, label, className) => (x ? `<a class="turn ${className}" href="${this.hashOf(x)}"><small>${label}</small><span>${esc(x.title)}</span></a>` : '');
        const back = theme || { title: s.title };
        const picture = e.image || e.portrait ? this.image(e, 'entry-image') : '';
        view.innerHTML = `
            <article class="wiki-entry entry-${e.section}">
                <a class="wiki-back" href="${theme ? this.hashOf(theme) : `#${s.id}`}">${esc(back.title)}</a>
                <header class="entry-head${picture ? ' has-picture' : ''}">
                    ${picture}
                    <div class="entry-title">
                        <h1>${esc(e.title)}${this.draftMark(e)}</h1>
                        ${e.subtitle ? `<p class="entry-lead">${esc(e.subtitle)}</p>` : ''}
                        <dl class="entry-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
                        <div class="wiki-actions">
                            ${this.downloadKey(e, true)}
                            ${this.isAdmin && isTheme ? `<a class="key key-main" href="#new/lore/${e.id}"><span>Добавить страницу</span></a>` : ''}
                            ${this.isAdmin ? `<a class="key" href="#edit/${e.id}"><span>Править</span></a>
                                <button type="button" class="key key-danger" data-remove="${e.id}"><span>Удалить</span></button>` : ''}
                        </div>
                    </div>
                </header>
                ${e.body ? `<div class="wiki-text">${this.markup(e.body)}</div>` : ''}
                ${contents.length ? `<section class="wiki-contents"><h2>Состав модуля</h2>${contents.map(c => `
                    <details${c.names.length <= 12 ? ' open' : ''}><summary>${esc(kindTitle(c.kind))}<span>${c.count}</span></summary>
                    <ul>${c.names.map(n => `<li>${esc(n)}</li>`).join('')}${c.count > c.names.length ? `<li>и ещё ${c.count - c.names.length}</li>` : ''}</ul></details>`).join('')}</section>` : ''}
                ${isTheme ? `<section class="wiki-pages"><h2>Страницы темы</h2>${pages.length ? this.rows('lore', pages) : '<p class="wiki-empty">Страниц пока нет.</p>'}</section>` : ''}
                ${siblings.length > 1 ? `<nav class="wiki-turns" aria-label="Страницы темы">${turn(siblings[at - 1], 'Назад', 'turn-prev')}${turn(siblings[at + 1], 'Дальше', 'turn-next')}</nav>` : ''}
                ${mentions.length ? `<section class="wiki-mentions"><h2>Упоминается в</h2>${mentions.map(x => `<a class="wiki-link" href="${this.hashOf(x)}" data-peek="${x.id}">${esc(x.title)}</a>`).join('')}</section>` : ''}
            </article>`;
    },

    markup(text) {
        return renderMarkup(text, (title, label) => {
            const target = this.byTitle.get(normalize(title));
            if (target) return `<a class="wiki-link" href="${this.hashOf(target)}" data-peek="${target.id}">${esc(label)}</a>`;
            // Записи ещё нет: игроку — обычный текст, админу — ссылка на создание.
            return this.isAdmin ? `<a class="wiki-link is-missing" href="#new/terms" data-new="${attr(title)}" title="Такой записи нет — создать понятие">${esc(label)}</a>` : esc(label);
        }, `${SERVER}/assets/images/wiki/`);
    },

    // ---------- поиск ----------
    renderSearch() {
        const query = normalize(search.value);
        if (!query) return this.render();
        const words = query.split(' ');
        const found = this.entries.map(e => {
            const title = e.titleNorm;
            const names = (e.file?.contents || []).flatMap(c => c.names);
            const all = e.searchAll;
            if (!words.every(w => all.includes(w))) return null;
            const inModule = names.filter(n => words.every(w => normalize(n).includes(w))).slice(0, 3);
            return { e, inModule, rank: title === query ? 0 : title.startsWith(query) ? 1 : words.every(w => title.includes(w)) ? 2 : 3 };
        }).filter(Boolean).sort((a, b) => a.rank - b.rank);

        this.hidePeek();
        // Рамки портретов уходят вместе с содержимым — их наблюдатели больше не нужны (как в render()).
        this.unwatch.forEach(off => off());
        this.unwatch = [];
        this.renderNav();
        view.innerHTML = `
            <header class="wiki-head"><div><h1>Поиск</h1><p>${found.length ? `Найдено записей: ${found.length}` : 'Ничего не нашлось. Попробуйте другое слово или его часть.'}</p></div></header>
            <ul class="wiki-rows">${found.map(({ e, inModule }) => `<li class="wiki-row row-found"><a class="row-main" href="${this.hashOf(e)}">
                <span class="row-title">${this.mark(e.title, words)}${this.draftMark(e)}</span><span class="row-by">${sectionById(e.section).title}${e.parentId ? `, тема «${esc(this.entry(e.parentId)?.title)}»` : ''}</span>
                <span class="row-text">${inModule.length ? `В модуле: ${inModule.map(n => this.mark(n, words)).join(', ')}` : this.mark(this.snippet(e, words), words)}</span></a></li>`).join('')}</ul>`;
        view.classList.remove('is-entering');
    },
    snippet(e, words) {
        if (e.subtitle && (words.some(w => normalize(e.subtitle).includes(w)) || !e.plain)) return e.subtitle;
        const at = Math.max(0, ...words.map(w => e.plainLower.indexOf(w)));
        const from = Math.max(0, at - 60);
        return `${from ? '…' : ''}${e.plain.slice(from, from + 200)}${e.plain.length > from + 200 ? '…' : ''}`;
    },
    mark(text, words) {
        const pattern = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/е/g, '[её]')).join('|');
        return text.split(new RegExp(`(${pattern})`, 'gi')).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
    },

    // ---------- подсказка над ссылкой на запись ----------
    showPeek(link) {
        const e = this.entry(link.dataset.peek);
        const text = e && (e.subtitle || e.plain.slice(0, 260));
        if (!text) return;
        const peek = $('wiki-peek');
        peek.innerHTML = `<b>${esc(e.title)}</b><p>${esc(text)}</p>`;
        peek.hidden = false;
        const scale = window.UiScale?.state.scale || 1;
        const at = link.getBoundingClientRect();
        const width = peek.offsetWidth * scale;
        const height = peek.offsetHeight * scale;
        const left = Math.min(Math.max(12, at.left), innerWidth - width - 12);
        const top = at.bottom + 8 + height > innerHeight ? at.top - height - 8 : at.bottom + 8;
        peek.style.left = `${left / scale}px`;
        peek.style.top = `${top / scale}px`;
    },
    hidePeek() { $('wiki-peek').hidden = true; },

    // ---------- действия ----------
    async download(button) {
        const e = this.entry(button.dataset.download);
        if (!e?.file || button.disabled) return;
        const text = button.querySelector('.key-text');
        const label = text.textContent;
        button.disabled = true;
        button.classList.add('is-loading');
        try {
            const response = await fetch(`${AppConfig.API_URL}/wiki/entries/${e.id}/file`, { credentials: 'include' });
            if (!response.ok) throw new Error((await response.json().catch(() => null))?.message || 'Файл не скачался');
            const chunks = [];
            let received = 0;
            const reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                received += value.length;
                button.style.setProperty('--progress', Math.min(1, received / e.file.size));
            }
            const url = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = e.file.name;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 10000);
            text.textContent = 'Скачано';
        } catch (error) {
            toast(error.message, 'error');
        } finally {
            button.disabled = false;
            button.classList.remove('is-loading');
            setTimeout(() => { text.textContent = label; button.style.removeProperty('--progress'); }, 1600);
        }
    },

    async remove(id) {
        const e = this.entry(id);
        if (!e || !window.confirm(`Удалить «${e.title}»?${e.file ? ' Файл модуля тоже удалится.' : ''} Вернуть запись будет нельзя.`)) return;
        try {
            await api.wiki.remove(e.id);
            this.setEntries(this.entries.filter(x => x.id !== e.id));
            toast('Запись удалена', 'success');
            this.go(e.parentId ? `#lore/${e.parentId}` : `#${e.section}`);
        } catch (error) {
            toast(error.message, 'error');
        }
    },

    renderEditor(section, id, parent) {
        const entry = id ? this.entry(id) : null;
        this.editor = new WikiEditor(view, {
            entry,
            section,
            parentId: parent,
            title: this.draftTitle,
            server: SERVER,
            entries: this.entries,
            preview: text => this.markup(text),
            onCancel: () => this.go(entry ? this.hashOf(entry) : parent ? `#lore/${parent}` : `#${section}`),
            onSaved: saved => {
                this.setEntries([...this.entries.filter(x => x.id !== saved.id), saved]);
                this.closeEditor();
                toast(entry ? 'Запись сохранена' : 'Запись добавлена', 'success');
                this.go(this.hashOf(saved));
            }
        });
        this.draftTitle = '';
    },

    bind() {
        window.addEventListener('hashchange', () => this.applyHash());
        window.addEventListener('beforeunload', e => { if (this.editor?.isDirty()) e.preventDefault(); });

        let timer = null;
        search.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => this.renderSearch(), 120);
        });
        // Поиск заменяет содержимое страницы — из правки в него уходим с тем же вопросом.
        search.addEventListener('focus', () => {
            if (!this.editor) return;
            if (!this.editor.isDirty()) return this.go(this.route.id ? `#${this.route.section}/${this.route.id}` : `#${this.route.section}`);
            search.blur();
            toast('Сначала сохраните запись или отмените правку');
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && document.activeElement === search && search.value) { search.value = ''; this.render(); }
            if (e.key === '/' && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) {
                e.preventDefault();
                search.focus();
            }
        });

        document.addEventListener('click', e => {
            const target = e.target.closest('.key, .nav-key, .chip, .wiki-row a, .wiki-card a, .wiki-nav-list a, .wiki-link, .wiki-back, .turn');
            if (!target) return;
            clickSound();
            if (target.dataset.new) this.draftTitle = target.dataset.new;
            if (target.dataset.download) this.download(target);
            if (target.dataset.remove) this.remove(target.dataset.remove);
            if (target.dataset.category !== undefined) {
                this.category[this.route.section] = target.dataset.category;
                this.render();
            }
            // Ссылка на уже открытый адрес (например, раздел во время поиска) — hashchange не сработает.
            const hash = target.getAttribute('href');
            if (hash?.startsWith('#') && hash === location.hash) this.applyHash();
        });

        ['mouseover', 'focusin'].forEach(type => document.addEventListener(type, e => {
            const link = e.target.closest?.('[data-peek]');
            if (link) this.showPeek(link);
        }));
        ['mouseout', 'focusout'].forEach(type => document.addEventListener(type, e => {
            if (e.target.closest?.('[data-peek]')) this.hidePeek();
        }));
        window.addEventListener('scroll', () => this.hidePeek(), { passive: true });
    }
};

wiki.init();
