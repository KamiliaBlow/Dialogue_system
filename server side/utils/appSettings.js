// Общие настройки системы (таблица app_settings): выключатели необязательных разделов.
// Нет строки в таблице — действует значение по умолчанию отсюда.
const DEFAULTS = {
    wiki_enabled: '0'        // вики сеттинга выключена, пока админ не включит её в панели
};

function getSetting(db, key) {
    return new Promise((resolve, reject) => {
        db.get('SELECT value FROM app_settings WHERE key = ?', [key], (err, row) => {
            if (err) return reject(err);
            resolve(row ? row.value : DEFAULTS[key]);
        });
    });
}

function setSetting(db, key, value) {
    return new Promise((resolve, reject) => {
        db.run(`INSERT INTO app_settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
            [key, String(value)], err => (err ? reject(err) : resolve()));
    });
}

module.exports = { getSetting, setSetting };
