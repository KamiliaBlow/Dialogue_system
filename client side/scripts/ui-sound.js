// Общий клик-звук интерфейса — тот же сигнал, что на баннере «ЗАПИСЬ» (briefing-menu.js).
// Подключается к навигационным кнопкам терминала и админки.
export function clickSound() {
    try { const a = new Audio('assets/sounds/click.mp3'); a.volume = .4; a.play().catch(() => {}); } catch { /* без звука */ }
}
