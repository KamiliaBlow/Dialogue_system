// Журнал безопасности: фиксирует признаки атак — превышение лимитов запросов (429),
// неудачные попытки входа, заблокированные источники запросов.
// Пишется ВСЕГДА (независимо от DEBUG) в logs/security-YYYY-MM-DD.log,
// файл меняется раз в сутки (простая ротация). WARN/ERROR дублируются в консоль.
const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');

function ensureLogDir() {
    if (!fs.existsSync(LOG_DIR)) {
        fs.mkdirSync(LOG_DIR, { recursive: true });
    }
}

function currentLogFile() {
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    return path.join(LOG_DIR, `security-${day}.log`);
}

function write(level, message, data) {
    ensureLogDir();
    const timestamp = new Date().toISOString();
    const logData = data ? ` | ${JSON.stringify(data)}` : '';
    const line = `[${timestamp}] [${level}] ${message}${logData}`;

    try {
        fs.appendFileSync(currentLogFile(), line + '\n');
    } catch (e) {
        console.error('[security-log] Ошибка записи в журнал:', e.message);
    }

    // В консоль — всегда: сервер могут запускать через start.bat без перенаправления в файл.
    if (level === 'WARN' || level === 'ERROR') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

// Контекст запроса: IP, метод, путь, агент. Пароли и тело запроса НЕ логируются.
function requestContext(req) {
    return {
        ip: req.ip,
        method: req.method,
        path: req.originalUrl || req.url,
        userAgent: req.headers['user-agent'] || '',
        origin: req.headers.origin || req.headers.referer || ''
    };
}

const securityLog = {
    // Превышен лимит запросов (429). limiter: 'auth' | 'api' | 'setup'.
    rateLimited(req, limiter) {
        write('WARN', `RATE LIMIT 429 (${limiter})`, { ...requestContext(req), limiter });
    },

    // Неудачная попытка входа. Пароль не логируется — только логин и причина.
    failedLogin(req, username, reason) {
        write('WARN', `FAILED LOGIN: "${username}" — ${reason}`, requestContext(req));
    },

    // Успешный вход (INFO): помогает отличить ваш вход от чужих попыток.
    loginSuccess(req, username) {
        write('INFO', `LOGIN OK: "${username}"`, requestContext(req));
    },

    // Заблокирован запрос без допустимого Origin/Referer (защита от CSRF).
    blockedOrigin(req, detail) {
        write('WARN', `BLOCKED ORIGIN: ${detail}`, requestContext(req));
    },

    // Прочее подозрительное поведение (кастомные проверки).
    suspicious(req, note, extra) {
        write('WARN', `SUSPICIOUS: ${note}`, { ...requestContext(req), ...(extra || {}) });
    }
};

module.exports = securityLog;
