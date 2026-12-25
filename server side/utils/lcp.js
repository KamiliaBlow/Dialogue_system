// Чтение .lcp — пакета контента Lancer для COMP/CON. Это обычный zip: в корне lcp_manifest.json
// (название, автор, версия) и JSON-файлы с содержимым (frames.json, weapons.json, …).
//
// Zip разбирается здесь, без сторонних библиотек: нужны только JSON из корня архива.
// На диск ничего не распаковывается; размер распакованного ограничен, поэтому «zip-бомба» не пройдёт.
const fs = require('fs');
const zlib = require('zlib');

const MAX_ENTRIES = 3000;
const MAX_JSON = 20 * 1024 * 1024;           // один файл после распаковки
const MAX_TOTAL = 60 * 1024 * 1024;          // все файлы вместе
const MAX_NAMES = 200;                       // названий на один вид содержимого

// Что показываем в составе модуля и в каком порядке.
const CONTENT_FILES = {
    'frames.json': 'frames',
    'weapons.json': 'weapons',
    'systems.json': 'systems',
    'mods.json': 'mods',
    'talents.json': 'talents',
    'core_bonuses.json': 'core_bonuses',
    'pilot_gear.json': 'pilot_gear',
    'manufacturers.json': 'manufacturers',
    'backgrounds.json': 'backgrounds',
    'skills.json': 'skills',
    'bonds.json': 'bonds',
    'reserves.json': 'reserves',
    'npc_classes.json': 'npc_classes',
    'npc_templates.json': 'npc_templates',
    'npc_features.json': 'npc_features',
    'statuses.json': 'statuses',
    'environments.json': 'environments',
    'sitreps.json': 'sitreps',
    'tags.json': 'tags'
};

class LcpError extends Error {}

const text = (value, max) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, max) : '');

function findEndOfCentralDirectory(buf) {
    // Запись в конце файла: 22 байта и комментарий до 65535.
    const stop = Math.max(0, buf.length - 22 - 65535);
    for (let i = buf.length - 22; i >= stop; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) return i;
    }
    return -1;
}

// Файлы из корня архива: имя → { method, compressed, size, offset }.
function listRoot(buf) {
    if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new LcpError('Файл не является архивом LCP');
    const end = findEndOfCentralDirectory(buf);
    if (end < 0) throw new LcpError('Архив LCP повреждён');
    const count = buf.readUInt16LE(end + 10);
    let pos = buf.readUInt32LE(end + 16);
    if (count > MAX_ENTRIES || pos === 0xffffffff) throw new LcpError('Архив LCP слишком большой');

    const files = new Map();
    for (let i = 0; i < count; i++) {
        if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new LcpError('Архив LCP повреждён');
        const nameLength = buf.readUInt16LE(pos + 28);
        const name = buf.toString('utf8', pos + 46, pos + 46 + nameLength);
        if (!name.includes('/') && !name.includes('\\')) {
            files.set(name.toLowerCase(), {
                encrypted: (buf.readUInt16LE(pos + 8) & 1) === 1,
                method: buf.readUInt16LE(pos + 10),
                compressed: buf.readUInt32LE(pos + 20),
                size: buf.readUInt32LE(pos + 24),
                offset: buf.readUInt32LE(pos + 42)
            });
        }
        pos += 46 + nameLength + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    }
    return files;
}

function readJson(buf, file, name, budget) {
    if (file.encrypted) throw new LcpError('Архив LCP защищён паролем');
    const at = file.offset;
    if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) throw new LcpError('Архив LCP повреждён');
    const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    const raw = buf.subarray(start, start + file.compressed);
    const limit = Math.min(MAX_JSON, budget.left);
    if (raw.length !== file.compressed) throw new LcpError('Архив LCP повреждён');
    if (file.size > limit || limit <= 0) throw new LcpError('Содержимое LCP слишком большое');

    let data;
    if (file.method === 0) data = raw;
    else if (file.method === 8) {
        try {
            data = zlib.inflateRawSync(raw, { maxOutputLength: limit });
        } catch (error) {
            throw new LcpError(error.code === 'ERR_BUFFER_TOO_LARGE' ? 'Содержимое LCP слишком большое' : `Не распаковывается ${name}`);
        }
    } else throw new LcpError(`Не распаковывается ${name}: неизвестное сжатие`);
    budget.left -= data.length;

    try {
        return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
        throw new LcpError(`${name} внутри LCP повреждён: это не JSON`);
    }
}

// Возвращает { name, author, version, description, website, contents: [{ kind, count, names }] }.
// Бросает LcpError с текстом для пользователя, если это не LCP.
function readLcp(filePath) {
    const buf = fs.readFileSync(filePath);
    let files;
    try {
        files = listRoot(buf);
    } catch (error) {
        if (error instanceof RangeError) throw new LcpError('Архив LCP повреждён');
        throw error;
    }
    const manifestFile = files.get('lcp_manifest.json');
    if (!manifestFile) throw new LcpError('Это не LCP: в корне архива нет lcp_manifest.json');

    const budget = { left: MAX_TOTAL };
    const manifest = readJson(buf, manifestFile, 'lcp_manifest.json', budget);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new LcpError('lcp_manifest.json внутри LCP повреждён');

    const contents = [];
    for (const [fileName, kind] of Object.entries(CONTENT_FILES)) {
        const file = files.get(fileName);
        if (!file) continue;
        const items = readJson(buf, file, fileName, budget);
        if (!Array.isArray(items) || !items.length) continue;
        const names = items.map(item => text(item && item.name, 120)).filter(Boolean);
        contents.push({ kind, count: items.length, names: names.slice(0, MAX_NAMES) });
    }

    const website = text(manifest.website, 300);
    return {
        name: text(manifest.name, 160),
        author: text(manifest.author, 120),
        version: text(manifest.version, 40),
        description: text(manifest.description, 2000),
        website: /^https?:\/\//i.test(website) ? website : '',
        contents
    };
}

module.exports = { readLcp, LcpError };
