// Вики сеттинга: HB-модули (.lcp), правила стола, лор, словарь понятий, ключевые персонажи.
//
// Раздел необязательный: пока wiki_enabled = 0 (utils/appSettings.js), игрокам API отвечает 403.
// Админ видит вики всегда — чтобы наполнить её до включения.
//
//  playerRoutes → /api/wiki        (requireAuth):  состояние, записи, скачивание .lcp;
//  editorRoutes → /api/editor/wiki (requireAdmin): записи, загрузка файлов, выключатель.
//
// .lcp лежат в storage/lcp, а не в assets: assets раздаются всем без входа, а модуль из черновика
// или выключенной вики скачиваться не должен. Картинки — в assets/images/wiki, как портреты.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const Logger = require('../utils/logger');
const { getSetting, setSetting } = require('../utils/appSettings');
const { readLcp, LcpError } = require('../utils/lcp');
const { portraitForClient } = require('../utils/portrait');
const { ASSETS_DIR, validateImageMagicBytes } = require('./editor/shared');

const SECTIONS = ['homebrew', 'rules', 'lore', 'terms', 'characters'];
const LCP_DIR = path.join(__dirname, '..', 'storage', 'lcp');
const IMAGE_DIR = path.join(ASSETS_DIR, 'images', 'wiki');
const IMAGE_PREFIX = '/assets/images/wiki/';
const LCP_NAME = /^lcp_[a-f0-9]{32}\.lcp$/;
const IMAGE_NAME = /^wiki_[a-f0-9]{32}\.(jpe?g|png|gif|webp)$/;
const BODY_IMAGES = /wiki_[a-f0-9]{32}\.(?:jpe?g|png|gif|webp)/g;   // картинки внутри текста: ![Подпись](wiki_….png)
const MAX_LCP_MB = 50;
const MAX_IMAGE_MB = 8;
const MAX_BODY = 60000;                        // символов в тексте записи
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;     // загружено, но не сохранено в запись

const all = (db, sql, args = []) => new Promise((res, rej) => db.all(sql, args, (e, rows) => (e ? rej(e) : res(rows))));
const one = (db, sql, args = []) => new Promise((res, rej) => db.get(sql, args, (e, row) => (e ? rej(e) : res(row))));
const run = (db, sql, args = []) => new Promise((res, rej) => db.run(sql, args, function (e) { e ? rej(e) : res(this); }));
const parseJSON = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
const removeFile = file => fs.promises.unlink(file).catch(() => {});

// Ошибка с текстом для пользователя; остальные уходят в журнал, а клиенту — общий ответ.
class UserError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}
const handle = fn => async (req, res) => {
    try {
        await fn(req, res);
    } catch (error) {
        if (error instanceof UserError) return res.status(error.status).json({ message: error.message });
        Logger.error('wiki:', error.message);
        if (!res.headersSent) res.status(500).json({ message: 'Ошибка вики' });
    }
};

const isEnabled = async db => (await getSetting(db, 'wiki_enabled')) === '1';
const isAdmin = async (db, userId) => (await one(db, 'SELECT is_admin FROM users WHERE id = ?', [userId]))?.is_admin === 1;

const SELECT_ENTRY = `SELECT w.*, g.name AS gc_name, g.image AS gc_image, g.portrait_scale, g.portrait_x, g.portrait_y,
        g.portrait_x_rel, g.portrait_y_rel, g.portrait_mirror
    FROM wiki_entries w LEFT JOIN global_characters g ON g.id = w.global_character_id`;
// Что видят игроки: опубликованное; страница лора — только вместе со своей темой.
const VISIBLE = `w.is_published = 1 AND (w.parent_id IS NULL
    OR EXISTS (SELECT 1 FROM wiki_entries p WHERE p.id = w.parent_id AND p.is_published = 1))`;

function entryOut(row) {
    const entry = {
        id: row.id, section: row.section, title: row.title, subtitle: row.subtitle, category: row.category,
        author: row.author, version: row.version, body: row.body, image: row.image,
        parentId: row.parent_id, sortOrder: row.sort_order,
        isPublished: row.is_published === 1, createdAt: row.created_at, updatedAt: row.updated_at
    };
    if (row.file_key) entry.file = { name: row.file_name, size: row.file_size, contents: parseJSON(row.lcp_contents, []) };
    // Своя картинка главнее портрета из каталога.
    if (row.gc_name) {
        entry.characterId = row.global_character_id;
        if (!row.image && row.gc_image) {
            const p = portraitForClient(row);
            entry.portrait = { image: row.gc_image, scale: p.portraitScale, xRel: p.portraitXRel, yRel: p.portraitYRel, mirror: p.portraitMirror };
        }
    }
    return entry;
}
const getEntry = async (db, id) => entryOut(await one(db, `${SELECT_ENTRY} WHERE w.id = ?`, [id]));

// ---------- игрок ----------
function playerRoutes(db) {
    const r = express.Router();

    // Нужен терминалу: показывать ли кнопку «Вики».
    r.get('/status', handle(async (req, res) => res.json({ enabled: await isEnabled(db) })));

    // Кто и что видит: выключенная вики и черновики — только админу.
    const viewer = async req => {
        const [enabled, admin] = await Promise.all([isEnabled(db), isAdmin(db, req.session.userId)]);
        if (!enabled && !admin) throw new UserError('Вики выключена', 403);
        return { enabled, admin };
    };

    // Все записи сразу, с текстом: поиск и ссылки между записями работают на клиенте без новых запросов.
    r.get('/', handle(async (req, res) => {
        const { enabled, admin } = await viewer(req);
        const rows = await all(db, `${SELECT_ENTRY} ${admin ? '' : `WHERE ${VISIBLE}`} ORDER BY w.title COLLATE NOCASE, w.id`);
        res.json({ enabled, isAdmin: admin, entries: rows.map(entryOut) });
    }));

    r.get('/entries/:id/file', handle(async (req, res) => {
        const { admin } = await viewer(req);
        const row = await one(db, 'SELECT file_key, file_name, is_published FROM wiki_entries WHERE id = ?', [req.params.id]);
        if (!row || !LCP_NAME.test(row.file_key) || (!row.is_published && !admin)) throw new UserError('Файл не найден', 404);
        const file = path.join(LCP_DIR, row.file_key);
        if (!fs.existsSync(file)) throw new UserError('Файл модуля отсутствует на сервере', 404);
        res.setHeader('Cache-Control', 'no-store');
        res.type('application/octet-stream');
        res.download(file, row.file_name);
    }));
    return r;
}

// ---------- админ ----------
const line = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function editorRoutes(db) {
    const r = express.Router();
    fs.mkdirSync(LCP_DIR, { recursive: true });
    fs.mkdirSync(IMAGE_DIR, { recursive: true });

    r.get('/wiki/settings', handle(async (req, res) => {
        const rows = await all(db, 'SELECT section, COUNT(*) AS total, SUM(is_published = 0) AS drafts FROM wiki_entries GROUP BY section');
        const counts = Object.fromEntries(SECTIONS.map(s => [s, { total: 0, drafts: 0 }]));
        rows.forEach(row => { counts[row.section] = { total: row.total, drafts: row.drafts }; });
        res.json({ enabled: await isEnabled(db), counts });
    }));

    r.put('/wiki/settings', handle(async (req, res) => {
        if (typeof req.body?.enabled !== 'boolean') throw new UserError('Укажите enabled: true или false');
        await setSetting(db, 'wiki_enabled', req.body.enabled ? '1' : '0');
        res.json({ enabled: req.body.enabled });
    }));

    // Поля записи из запроса. Файл и картинка — только имена, которые выдал сам сервер при загрузке.
    async function fromBody(body, current) {
        const b = body || {};
        if (!SECTIONS.includes(b.section)) throw new UserError('Неизвестный раздел вики');
        const title = line(b.title, 160);
        if (!title) throw new UserError('Укажите название');
        const text = typeof b.body === 'string' ? b.body.replace(/\r\n/g, '\n').trim() : '';
        if (text.length > MAX_BODY) throw new UserError(`Текст длиннее ${MAX_BODY} символов — разделите его на несколько записей`);

        const image = typeof b.image === 'string' ? b.image : '';
        if (image && !(image.startsWith(IMAGE_PREFIX) && IMAGE_NAME.test(image.slice(IMAGE_PREFIX.length)))) throw new UserError('Недопустимая ссылка на картинку');

        let characterId = null;
        if (b.section === 'characters' && b.characterId) {
            characterId = Number(b.characterId);
            const found = Number.isInteger(characterId) && await one(db, 'SELECT id FROM global_characters WHERE id = ?', [characterId]);
            if (!found) throw new UserError('Персонаж не найден в каталоге');
        }

        // Лор: без parentId — тема, с parentId — страница этой темы. Глубже двух уровней не вкладываем.
        let parentId = null;
        const hasPages = !!current && !!await one(db, 'SELECT 1 FROM wiki_entries WHERE parent_id = ?', [current.id]);
        if (b.section === 'lore' && b.parentId) {
            parentId = Number(b.parentId);
            const theme = Number.isInteger(parentId) && parentId !== current?.id
                && await one(db, "SELECT id FROM wiki_entries WHERE id = ? AND section = 'lore' AND parent_id IS NULL", [parentId]);
            if (!theme) throw new UserError('Тема не найдена');
        }
        if (hasPages && (parentId || b.section !== 'lore')) throw new UserError('В теме есть страницы: сначала перенесите или удалите их');
        const order = b.section === 'lore' ? Math.round(Number(b.sortOrder)) || 0 : 0;

        // fileKey: не передан — файл остаётся прежним, пустая строка — убрать, имя — заменить.
        let file = { key: current?.file_key || '', name: current?.file_name || '', size: current?.file_size || 0, contents: current?.lcp_contents || '[]' };
        const noFile = { key: '', name: '', size: 0, contents: '[]' };
        if (b.section !== 'homebrew' || b.fileKey === '') file = noFile;
        else if (b.fileKey !== undefined && b.fileKey !== file.key) {
            if (typeof b.fileKey !== 'string' || !LCP_NAME.test(b.fileKey)) throw new UserError('Недопустимый файл модуля');
            const full = path.join(LCP_DIR, b.fileKey);
            if (!fs.existsSync(full)) throw new UserError('Загруженный файл не найден — загрузите его ещё раз');
            const name = line(b.fileName, 160).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'module.lcp';
            file = { key: b.fileKey, name: /\.lcp$/i.test(name) ? name : `${name}.lcp`, size: fs.statSync(full).size, contents: JSON.stringify(parseLcp(full).contents) };
        }

        return {
            section: b.section, title, subtitle: line(b.subtitle, 300), category: line(b.category, 80), author: line(b.author, 120),
            version: line(b.version, 40), body: text, image, global_character_id: characterId, is_published: b.isPublished === false ? 0 : 1,
            file_key: file.key, file_name: file.name, file_size: file.size, lcp_contents: file.contents,
            parent_id: parentId, sort_order: Math.min(9999, Math.max(0, order))
        };
    }

    function parseLcp(file) {
        try {
            return readLcp(file);
        } catch (error) {
            if (error instanceof LcpError) throw new UserError(error.message);
            throw error;
        }
    }

    // Файл удаляется, только если на него не ссылается ни одна запись.
    async function dropUnused(row) {
        if (row.file_key && LCP_NAME.test(row.file_key) && !await one(db, 'SELECT 1 FROM wiki_entries WHERE file_key = ?', [row.file_key])) {
            await removeFile(path.join(LCP_DIR, row.file_key));
        }
        const image = path.posix.basename(row.image || '');
        if (IMAGE_NAME.test(image) && !await one(db, 'SELECT 1 FROM wiki_entries WHERE image = ? OR instr(body, ?) > 0', [row.image, image])) {
            await removeFile(path.join(IMAGE_DIR, image));
        }
        // Картинку из текста могли вырезать, чтобы вставить в другую запись: не удаляем сразу, а даём сутки
        // (отсчёт — от даты файла) — потом лишнее уберёт sweepOrphans.
        const now = new Date();
        for (const name of new Set(row.body.match(BODY_IMAGES))) await fs.promises.utimes(path.join(IMAGE_DIR, name), now, now).catch(() => {});
    }

    // Загруженное, но так и не сохранённое в запись (окно правки закрыли) — старше суток удаляется.
    async function sweepOrphans() {
        const rows = await all(db, 'SELECT file_key, image, body FROM wiki_entries');
        const used = new Set(rows.flatMap(row => [row.file_key, path.posix.basename(row.image || ''), ...(row.body.match(BODY_IMAGES) || [])]));
        for (const [dir, pattern] of [[LCP_DIR, LCP_NAME], [IMAGE_DIR, IMAGE_NAME]]) {
            for (const name of await fs.promises.readdir(dir)) {
                if (!pattern.test(name) || used.has(name)) continue;
                const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
                if (stat && Date.now() - stat.mtimeMs > ORPHAN_AGE_MS) await removeFile(path.join(dir, name));
            }
        }
    }

    r.post('/wiki/entries', handle(async (req, res) => {
        const data = await fromBody(req.body, null);
        const keys = Object.keys(data);
        const result = await run(db, `INSERT INTO wiki_entries (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, Object.values(data));
        res.status(201).json({ entry: await getEntry(db, result.lastID) });
    }));

    r.put('/wiki/entries/:id', handle(async (req, res) => {
        const current = await one(db, 'SELECT * FROM wiki_entries WHERE id = ?', [req.params.id]);
        if (!current) throw new UserError('Запись не найдена', 404);
        const data = await fromBody(req.body, current);
        await run(db, `UPDATE wiki_entries SET ${Object.keys(data).map(k => `${k} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [...Object.values(data), current.id]);
        await dropUnused(current);
        res.json({ entry: await getEntry(db, current.id) });
    }));

    r.delete('/wiki/entries/:id', handle(async (req, res) => {
        const current = await one(db, 'SELECT * FROM wiki_entries WHERE id = ?', [req.params.id]);
        if (!current) throw new UserError('Запись не найдена', 404);
        if (await one(db, 'SELECT 1 FROM wiki_entries WHERE parent_id = ?', [current.id])) throw new UserError('В теме есть страницы: сначала перенесите или удалите их', 409);
        await run(db, 'DELETE FROM wiki_entries WHERE id = ?', [current.id]);
        await dropUnused(current);
        res.json({ ok: true });
    }));

    // Приём одного файла в поле file; ошибки multer — понятным текстом.
    function receive({ dir, prefix, maxMb, allowed, message }) {
        const up = multer({
            storage: multer.diskStorage({
                destination: (rq, f, cb) => cb(null, dir),
                filename: (rq, f, cb) => cb(null, `${prefix}_${crypto.randomBytes(16).toString('hex')}${path.extname(f.originalname).toLowerCase()}`)
            }),
            limits: { fileSize: maxMb * 1024 * 1024, files: 1 },
            fileFilter: (rq, f, cb) => (allowed.test(f.originalname) ? cb(null, true) : cb(new Error(message)))
        }).single('file');
        return (req, res) => new Promise((resolve, reject) => up(req, res, error => {
            if (error) return reject(new UserError(error.code === 'LIMIT_FILE_SIZE' ? `Файл больше ${maxMb} МБ` : error.message));
            if (!req.file) return reject(new UserError('Файл не загружен'));
            resolve(req.file);
        }));
    }
    const receiveLcp = receive({ dir: LCP_DIR, prefix: 'lcp', maxMb: MAX_LCP_MB, allowed: /\.lcp$/i, message: 'Нужен файл .lcp' });
    const receiveImage = receive({ dir: IMAGE_DIR, prefix: 'wiki', maxMb: MAX_IMAGE_MB, allowed: /\.(jpe?g|png|gif|webp)$/i, message: 'Нужна картинка: jpg, png, gif или webp' });

    // Ответ — разобранный манифест: форма заполняет по нему название, автора, версию и описание.
    r.post('/wiki/upload-lcp', handle(async (req, res) => {
        const file = await receiveLcp(req, res);
        let lcp;
        try {
            lcp = parseLcp(file.path);
        } catch (error) {
            await removeFile(file.path);
            throw error;
        }
        sweepOrphans().catch(error => Logger.warn('wiki sweep:', error.message));
        // multer отдаёт имя файла в latin1 — возвращаем кириллицу на место.
        const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
        res.json({ fileKey: file.filename, fileName: name.includes('\uFFFD') ? file.originalname : name, size: file.size, lcp });
    }));

    r.post('/wiki/upload-image', handle(async (req, res) => {
        const file = await receiveImage(req, res);
        if (!validateImageMagicBytes(file)) {
            await removeFile(file.path);
            throw new UserError('Файл не является корректным изображением');
        }
        sweepOrphans().catch(error => Logger.warn('wiki sweep:', error.message));
        res.json({ path: IMAGE_PREFIX + file.filename });
    }));

    return r;
}

module.exports = { playerRoutes, editorRoutes, SECTIONS };
