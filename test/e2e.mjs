// E2E-проверка index.html в настоящем Chrome через DevTools Protocol.
// Запуск: node test/e2e.mjs   (нужен google-chrome или CHROME=/path/to/chrome)
import { spawn } from 'node:child_process';
import { rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROFILE = path.join(ROOT, '.tmp', 'chrome-e2e');
const PAGE_URL = 'file://' + path.join(ROOT, 'index.html');
const PORT = 9333;
const CHROME = process.env.CHROME || 'google-chrome';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s == null ? '' : s).replace(/[\u00a0\u202f]/g, ' ').trim();

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  [' + detail + ']' : ''}`);
  if (!ok) failures++;
}

/* ---------- запуск браузера ---------- */

await rm(PROFILE, { recursive: true, force: true });
await mkdir(PROFILE, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
  '--no-default-browser-check', '--disable-dev-shm-usage', '--disable-extensions',
  '--mute-audio', '--disable-background-networking',
  `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`, 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });

let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d.toString(); });

let ws = null;
let finished = false;

function shutdown(code) {
  if (finished) return;
  finished = true;
  try { if (ws) ws.close(); } catch { /* ignore */ }
  try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
  rm(PROFILE, { recursive: true, force: true }).catch(() => {});
  process.exit(code);
}

setTimeout(() => {
  console.error('TIMEOUT: сценарий не завершился за 150 с');
  if (chromeErr) console.error(chromeErr.split('\n').slice(-10).join('\n'));
  shutdown(1);
}, 150000);

async function findTarget() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch { /* Chrome ещё стартует */ }
    await sleep(150);
  }
  throw new Error('не удалось получить отладочную цель Chrome');
}

/* ---------- минимальный CDP-клиент ---------- */

const target = await findTarget();
ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });

let msgId = 0;
const pending = new Map();
const waiters = new Map();
const consoleErrors = [];
const exceptions = [];
const networkUrls = [];

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    exceptions.push(msg.params.exceptionDetails.text + ' ' + (msg.params.exceptionDetails.exception?.description || ''));
  }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
    consoleErrors.push(msg.params.entry.text);
  }
  if (msg.method === 'Network.requestWillBeSent') {
    networkUrls.push(msg.params.request.url);
  }
  const list = waiters.get(msg.method);
  if (list && list.length) list.shift()(msg.params);
};

function send(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

function once(method, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const list = waiters.get(method) || [];
    const timer = setTimeout(() => reject(new Error(`нет события ${method}`)), timeoutMs);
    list.push((params) => { clearTimeout(timer); resolve(params); });
    waiters.set(method, list);
  });
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true
  });
  if (res.exceptionDetails) {
    throw new Error('JS: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result.value;
}

async function waitFor(expression, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if (await evaluate(expression)) return true; } catch { /* ещё грузится */ }
    await sleep(100);
  }
  throw new Error(`условие не выполнено: ${expression}`);
}

async function openPage() {
  const loaded = once('Page.loadEventFired');
  await send('Page.navigate', { url: PAGE_URL });
  await loaded;
  await waitFor(`!!document.querySelector('.stat .value')`);
}

// Заполнить форму и отправить: как пользователь — input-события + submit.
async function fillAndSubmit(title, amount) {
  await evaluate(`(() => {
    const t = document.querySelector('#f-title');
    t.value = ${JSON.stringify(title)};
    t.dispatchEvent(new Event('input', { bubbles: true }));
    const a = document.querySelector('#f-amount');
    a.value = ${JSON.stringify(amount)};
    a.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form .btn').click();
    return true;
  })()`);
  await sleep(150);
}

// Ползунок месяцев: выставить число месяцев и дождаться перерисовки.
async function setMonthsSlider(value) {
  await evaluate(`(() => {
    const s = document.querySelector('#f-months');
    s.value = String(${value});
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return s.value;
  })()`);
  await waitFor(`document.querySelector('#f-months').value === ${JSON.stringify(String(value))}`);
  await sleep(100);
}

// Выбор месяца в нативном <select>: событие change, как у пользователя.
async function selectMonth(key, titleFragment) {
  await evaluate(`(() => {
    const s = document.querySelector('.month-select select');
    s.value = ${JSON.stringify(key)};
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return s.value;
  })()`);
  await waitFor(`document.querySelector('h1').textContent.includes(${JSON.stringify(titleFragment)})`);
  await sleep(120);
}

async function monthOptionTexts() {
  return evaluate(`[...document.querySelectorAll('.month-select option')].map(o => o.textContent.replace(/\\u00a0/g, ' ').trim())`);
}

await send('Runtime.enable');
await send('Page.enable');
await send('Log.enable');
await send('Network.enable');

/* ---------- сценарий ---------- */

await openPage();

/* 1. Исходное состояние: декабрь с демо-данными, 6 месяцев, ползунок на 1 */

const initial = await evaluate(`(() => {
  const stats = [...document.querySelectorAll('.stat .value')].map(e => e.textContent);
  const rows = [...document.querySelectorAll('.rows .row')].map(r => ({
    title: r.querySelector('.row-title').textContent,
    amount: r.querySelector('.row-amount').textContent,
    done: r.classList.contains('done')
  }));
  const slider = document.querySelector('#f-months');
  return {
    stats,
    rows,
    selectValue: document.querySelector('.month-select select').value,
    optionCount: document.querySelectorAll('.month-select option').length,
    h1: document.querySelector('h1').textContent,
    foot: document.querySelector('.foot').textContent,
    total: document.querySelector('.list-foot strong').textContent,
    bars: document.querySelectorAll('.bars .bar-row').length,
    donut: document.querySelector('.donut-value').getAttribute('stroke-dasharray'),
    sliderMin: slider.min,
    sliderMax: slider.max,
    sliderValue: slider.value,
    sliderBadge: document.querySelector('.slider-value').textContent.trim(),
    preview: !!document.querySelector('.range-preview'),
    splitDisabled: document.querySelector('.split-toggle .cb').disabled,
    splitChecked: document.querySelector('.split-toggle .cb').checked
  };
})()`);

check('в выпадающем списке 6 месяцев', initial.optionCount === 6, `опций: ${initial.optionCount}`);
check('по умолчанию выбран декабрь 2026', initial.selectValue === '2026-12', initial.selectValue);
check('заголовок показывает декабрь 2026', initial.h1.includes('Расходы на декабрь 2026'), initial.h1.trim());
check('отрисовано 8 исходных трат', initial.rows.length === 8, `строк: ${initial.rows.length}`);
check('итог декабря = 75 600 ₽', norm(initial.stats[0]).includes('75 600'), norm(initial.stats[0]));
check('оплачено = 45 900 ₽', norm(initial.stats[1]).includes('45 900'), norm(initial.stats[1]));
check('осталось = 29 700 ₽', norm(initial.stats[2]).includes('29 700'), norm(initial.stats[2]));
check('график: 8 столбцов', initial.bars === 8, `столбцов: ${initial.bars}`);
check('диаграмма готовности ~60.7%', initial.donut.startsWith('60.7'), initial.donut);
check('3 траты отмечены выполненными', initial.rows.filter((r) => r.done).length === 3);
check('ползунок: 1..6 месяцев, по умолчанию 1', initial.sliderMin === '1' && initial.sliderMax === '6' && initial.sliderValue === '1',
  `${initial.sliderMin}..${initial.sliderMax}, значение ${initial.sliderValue}`);
check('бейдж ползунка: «1 месяц»', initial.sliderBadge === '1 месяц', initial.sliderBadge);
check('превью диапазона скрыто при 1 месяце', initial.preview === false);
check('чекбокс «разделить» заблокирован на 1 месяце', initial.splitDisabled === true && initial.splitChecked === false,
  `disabled=${initial.splitDisabled}, checked=${initial.splitChecked}`);

const opts0 = await monthOptionTexts();
check('опции содержат названия месяцев', opts0[0].startsWith('Декабрь 2026') && opts0[5].startsWith('Май 2027'), opts0.join(' | '));
check('в опции декабря виден его итог', opts0[0].includes('75 600'), opts0[0]);
check('пустые месяцы помечены «пусто»', opts0.slice(1).every((t) => t.includes('пусто')), opts0.slice(1).join(' | '));
check('внизу итог по 6 месяцам', /За 6 месяцев/.test(initial.foot) && norm(initial.foot).includes('75 600'), norm(initial.foot).slice(0, 120));

/* 2. Форма: пустое название и плохая сумма не добавляются */

await evaluate(`(() => {
  document.querySelector('#f-title').value = '';
  document.querySelector('#f-title').dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#f-amount').value = '100';
  document.querySelector('#f-amount').dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('form .btn').click();
  return true;
})()`);
const emptyErr = await evaluate(`(document.querySelector('.err') || {}).textContent || ''`);
check('пустое название не добавляется', /название/i.test(emptyErr), emptyErr.trim());
check('число строк не изменилось', (await evaluate(`document.querySelectorAll('.rows .row').length`)) === 8);

await fillAndSubmit('Проверка ввода', '12 34,5,6');
const badAmountErr = await evaluate(`(document.querySelector('.err') || {}).textContent || ''`);
check('некорректная сумма отклонена', /сумма/i.test(badAmountErr), badAmountErr.trim());
check('после ошибки строк по-прежнему 8', (await evaluate(`document.querySelectorAll('.rows .row').length`)) === 8);

/* 3. Обычное добавление одной траты в декабрь */

await fillAndSubmit('Тестовая покупка', '1 234,50');
await waitFor(`document.querySelectorAll('.rows .row').length === 9`);

const added = await evaluate(`(() => {
  const rows = [...document.querySelectorAll('.rows .row')];
  const last = rows[rows.length - 1];
  return {
    count: rows.length,
    title: last.querySelector('.row-title').textContent,
    amount: last.querySelector('.row-amount').textContent,
    total: document.querySelector('.list-foot strong').textContent,
    stats: [...document.querySelectorAll('.stat .value')].map(e => e.textContent),
    titleInput: document.querySelector('#f-title').value,
    amountInput: document.querySelector('#f-amount').value,
    sliderValue: document.querySelector('#f-months').value
  };
})()`);

check('трата добавлена в конец списка', added.count === 9 && added.title === 'Тестовая покупка', added.title);
check('сумма с запятой разобрана', norm(added.amount) === '1 234,50 ₽', norm(added.amount));
check('итог пересчитан: 76 834,50 ₽', norm(added.total).includes('76 834,50'), norm(added.total));
check('форма очищена, ползунок вернулся на 1 месяц', added.titleInput === '' && added.sliderValue === '1');
check('«осталось» выросло до 30 934,50 ₽', norm(added.stats[2]).includes('30 934,50'), norm(added.stats[2]));

/* 4. Чекбокс и фильтры в декабре */

await evaluate(`(() => {
  const cbs = document.querySelectorAll('.rows .row .cb');
  cbs[cbs.length - 1].click();
  return true;
})()`);
await waitFor(`[...document.querySelectorAll('.rows .row')].pop().classList.contains('done')`);

const afterToggle = await evaluate(`(() => ({
  doneRows: document.querySelectorAll('.rows .row.done').length,
  paid: document.querySelectorAll('.stat .value')[1].textContent,
  left: document.querySelectorAll('.stat .value')[2].textContent
}))()`);
check('чекбокс отмечает трату (4 из 9)', afterToggle.doneRows === 4, `done: ${afterToggle.doneRows}`);
check('оплачено = 47 134,50 ₽', norm(afterToggle.paid).includes('47 134,50'), norm(afterToggle.paid));
check('осталось = 29 700 ₽', norm(afterToggle.left).includes('29 700'), norm(afterToggle.left));

await evaluate(`(() => {
  [...document.querySelectorAll('.chip')].find(b => b.textContent.includes('Оплачено')).click();
  return true;
})()`);
await sleep(150);
check('фильтр «Оплачено» показывает 4', (await evaluate(`document.querySelectorAll('.rows .row').length`)) === 4);
await evaluate(`(() => {
  [...document.querySelectorAll('.chip')].find(b => b.textContent.trim().startsWith('Все')).click();
  return true;
})()`);
await sleep(120);

/* 5. Ползунок: выбор «на 3 месяца» и превью */

await evaluate(`(() => {
  const a = document.querySelector('#f-amount');
  a.value = '1000';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await setMonthsSlider(3);

const sliderState = await evaluate(`(() => ({
  value: document.querySelector('#f-months').value,
  badge: document.querySelector('.slider-value').textContent.trim(),
  preview: document.querySelector('.range-preview').textContent.replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim(),
  aria: document.querySelector('#f-months').getAttribute('aria-valuetext'),
  fill: document.querySelector('#f-months').style.getPropertyValue('--fill'),
  splitDisabled: document.querySelector('.split-toggle .cb').disabled,
  splitNote: document.querySelector('.split-note').textContent.replace(/\s+/g, ' ').trim()
}))()`);

check('ползунок встал на 3 месяца', sliderState.value === '3', sliderState.value);
check('бейдж: «3 месяца»', sliderState.badge === '3 месяца', sliderState.badge);
check('превью: декабрь — февраль, 3 записи', /3 записи/.test(sliderState.preview) &&
  sliderState.preview.includes('декабрь 2026 — февраль 2027'), sliderState.preview);
check('превью считает сумму серии', sliderState.preview.includes('1 000 ₽') && sliderState.preview.includes('3 000 ₽'), sliderState.preview);
check('aria-valuetext описывает диапазон', /3 месяца: декабрь 2026 — февраль 2027/.test(sliderState.aria || ''), sliderState.aria);
check('заливка ползунка 40%', sliderState.fill === '40%', sliderState.fill);
check('чекбокс «разделить» доступен при 3 месяцах', sliderState.splitDisabled === false);
check('подсказка про повтор суммы без разделения', /повторится в каждом из 3/.test(sliderState.splitNote), sliderState.splitNote);

/* 5a. Чекбокс разделения: 1 000 ₽ на 3 месяца -> 334, 334 и 332 (остаток в последнем) */

await evaluate(`(() => { document.querySelector('.split-toggle .cb').click(); return true; })()`);
await waitFor(`document.querySelector('.split-toggle .cb').checked === true`);
await sleep(120);

const splitPreview = await evaluate(`(() => ({
  checked: document.querySelector('.split-toggle .cb').checked,
  note: document.querySelector('.split-note').textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
  preview: document.querySelector('.range-preview').textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
}))()`);

check('чекбокс включается', splitPreview.checked === true);
check('подсказка: 1 000 -> 334, остаток в последнем',
  /1 000 ₽ → 334 ₽/.test(splitPreview.note) && /остаток — в последнем/.test(splitPreview.note), splitPreview.note);
check('превью: по 334 ₽, последний — 332 ₽, всего 1 000 ₽',
  splitPreview.preview.includes('334 ₽') && splitPreview.preview.includes('332 ₽') &&
  splitPreview.preview.includes('1 000 ₽'), splitPreview.preview);
check('превью не обещает больше введённого (нет 1 002)',
  !splitPreview.preview.includes('1 002'), splitPreview.preview);

// ровное деление: 900 ₽ на 3 месяца без остатка
await evaluate(`(() => {
  const a = document.querySelector('#f-amount');
  a.value = '900';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await sleep(150);
const evenShare = await evaluate(`(() => ({
  note: document.querySelector('.split-note').textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
  preview: document.querySelector('.range-preview').textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
}))()`);
check('ровное деление: по 300 ₽, всего 900 ₽',
  evenShare.preview.includes('300 ₽') && evenShare.preview.includes('900 ₽'), evenShare.preview);
check('при ровном делении последний месяц не упоминается',
  !/последний/.test(evenShare.preview) && !/остаток/.test(evenShare.note), evenShare.preview);

// слишком маленькая сумма: на 3 месяца нужно минимум 3 ₽
await evaluate(`(() => {
  const t = document.querySelector('#f-title');
  t.value = 'Мелочь';
  t.dispatchEvent(new Event('input', { bubbles: true }));
  const a = document.querySelector('#f-amount');
  a.value = '2';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('form .btn').click();
  return true;
})()`);
await sleep(150);
const smallErr = await evaluate(`(document.querySelector('.err') || {}).textContent || ''`);
check('2 ₽ на 3 месяца отклонены', /Слишком маленькая сумма/.test(smallErr), smallErr.trim());
check('строк по-прежнему 9', (await evaluate(`document.querySelectorAll('.rows .row').length`)) === 9);

await evaluate(`(() => {
  const a = document.querySelector('#f-amount');
  a.value = '1000';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await sleep(150);
check('ошибка скрывается при исправлении ввода', (await evaluate(`!!document.querySelector('.err')`)) === false);

await evaluate(`(() => {
  const t = document.querySelector('#f-title');
  t.value = 'Страховка';
  t.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('form .btn').click();
  return true;
})()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 10`);

const splitBatch = await evaluate(`(() => {
  const rows = [...document.querySelectorAll('.rows .row')];
  const last = rows[rows.length - 1];
  return {
    rows: rows.length,
    amount: last.querySelector('.row-amount').textContent,
    total: document.querySelector('.list-foot strong').textContent,
    left: document.querySelectorAll('.stat .value')[2].textContent,
    toast: (document.querySelector('.toast') || {}).textContent || '',
    options: [...document.querySelectorAll('.month-select option')].map(o => o.textContent.replace(/\u00a0/g, ' ').trim())
  };
})()`);

check('в декабре строка на 334 ₽, а не на 1 000', norm(splitBatch.amount) === '334 ₽', norm(splitBatch.amount));
check('итог декабря 77 168,50 ₽', norm(splitBatch.total).includes('77 168,50'), norm(splitBatch.total));
check('осталось 30 034 ₽', norm(splitBatch.left).includes('30 034'), norm(splitBatch.left));
check('январь получил 334 ₽', splitBatch.options[1].includes('334'), splitBatch.options[1]);
check('февраль получил 332 ₽ — остаток съеден', splitBatch.options[2].includes('332'), splitBatch.options[2]);
check('сумма серии ровно 1 000 ₽ (334 + 334 + 332)',
  splitBatch.options[1].includes('334') && splitBatch.options[2].includes('332'), splitBatch.options.slice(1, 3).join(' | '));
check('тост: по 334 ₽, последний — 332 ₽',
  norm(splitBatch.toast).includes('по 334 ₽') && norm(splitBatch.toast).includes('последний — 332 ₽'), norm(splitBatch.toast));

await evaluate(`(() => { document.querySelector('.toast button').click(); return true; })()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 9`);
check('отмена убрала серию с разделением',
  norm(await evaluate(`document.querySelector('.list-foot strong').textContent`)).includes('76 834,50'));

// после добавления форма очищается и ползунок возвращается на 1 — готовим 3 месяца заново
await setMonthsSlider(3);
await evaluate(`(() => {
  const a = document.querySelector('#f-amount');
  a.value = '1000';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);

const splitOff = await evaluate(`(() => ({
  checked: document.querySelector('.split-toggle .cb').checked,
  preview: document.querySelector('.range-preview').textContent.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
}))()`);
check('после добавления чекбокс снят', splitOff.checked === false);
check('без чекбокса снова по 1 000 ₽ на все 3 000 ₽', splitOff.preview.includes('1 000 ₽') && splitOff.preview.includes('3 000 ₽'), splitOff.preview);

/* 6. Одна запись на 3 месяца: декабрь + январь + февраль, отмена серии */

await fillAndSubmit('Подписка', '1000');
await waitFor(`document.querySelectorAll('.rows .row').length === 10`);

const batch = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  total: document.querySelector('.list-foot strong').textContent,
  left: document.querySelectorAll('.stat .value')[2].textContent,
  toast: (document.querySelector('.toast') || {}).textContent || '',
  hasUndo: !!document.querySelector('.toast button'),
  options: [...document.querySelectorAll('.month-select option')].map(o => o.textContent.replace(/\\u00a0/g, ' ').trim()),
  sliderValue: document.querySelector('#f-months').value
}))()`);

check('в декабре появилась 1 новая строка', batch.rows === 10, `строк: ${batch.rows}`);
check('итог декабря 77 834,50 ₽', norm(batch.total).includes('77 834,50'), norm(batch.total));
check('осталось 30 700 ₽', norm(batch.left).includes('30 700'), norm(batch.left));
check('тост сообщает о 3 записях', /Добавлено 3 записи/.test(batch.toast) &&
  batch.toast.includes('декабрь 2026 — февраль 2027'), batch.toast.trim());
check('у тоста есть кнопка отмены', batch.hasUndo === true);
check('январь получил 1 000 ₽', batch.options[1].includes('1 000'), batch.options[1]);
check('февраль получил 1 000 ₽', batch.options[2].includes('1 000'), batch.options[2]);
check('март остался пустым', batch.options[3].includes('пусто'), batch.options[3]);
check('ползунок сброшен на 1 месяц', batch.sliderValue === '1', batch.sliderValue);

await evaluate(`(() => { document.querySelector('.toast button').click(); return true; })()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 9`);
const afterUndoBatch = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  total: document.querySelector('.list-foot strong').textContent,
  toast: document.querySelector('.toast'),
  options: [...document.querySelectorAll('.month-select option')].map(o => o.textContent.replace(/\\u00a0/g, ' ').trim())
}))()`);
check('отмена серии убрала декабрьскую строку', afterUndoBatch.rows === 9);
check('итог вернулся к 76 834,50 ₽', norm(afterUndoBatch.total).includes('76 834,50'), norm(afterUndoBatch.total));
check('отмена убрала и январь с февралём',
  afterUndoBatch.options[1].includes('пусто') && afterUndoBatch.options[2].includes('пусто'),
  afterUndoBatch.options.slice(1, 3).join(' | '));
check('тост закрылся после отмены', afterUndoBatch.toast === null);

/* 7. Повторяем серию уже без отмены — она должна остаться в трёх месяцах */

await evaluate(`(() => {
  const t = document.querySelector('#f-title');
  t.value = 'Подписка';
  t.dispatchEvent(new Event('input', { bubbles: true }));
  const a = document.querySelector('#f-amount');
  a.value = '1000';
  a.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
await setMonthsSlider(3);
await evaluate(`(() => { document.querySelector('form .btn').click(); return true; })()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 10`);

/* 8. Переключение на январь: своя строка серии + новая трата */

await selectMonth('2027-01', 'январь 2027');
const january = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  titles: [...document.querySelectorAll('.rows .row-title')].map(e => e.textContent),
  total: document.querySelector('.list-foot strong').textContent,
  sliderMin: document.querySelector('#f-months').min,
  sliderMax: document.querySelector('#f-months').max,
  button: document.querySelector('form .btn').textContent.trim(),
  bars: document.querySelectorAll('.bars .bar-row').length,
  empty: document.querySelectorAll('.panel .empty').length
}))()`);

check('в январе ровно одна строка серии', january.rows === 1 && january.titles[0] === 'Подписка',
  `${january.rows}: ${january.titles.join(', ')}`);
check('итог января 1 000 ₽', norm(january.total).includes('1 000'), norm(january.total));
check('ползунок в январе: 1..5 месяцев', january.sliderMin === '1' && january.sliderMax === '5',
  `${january.sliderMin}..${january.sliderMax}`);
check('кнопка формы говорит про январь', january.button === 'Добавить в январь', january.button);
check('график января строится по его строке', january.bars === 1 && january.empty === 0, `столбцов: ${january.bars}, плашек: ${january.empty}`);

await fillAndSubmit('Хлеб', '500');
await waitFor(`document.querySelectorAll('.rows .row').length === 2`);
check('вторая трата января добавлена', norm(await evaluate(`document.querySelector('.list-foot strong').textContent`)).includes('1 500'));

/* 9. Февраль и март: у каждого месяца своя строка */

await selectMonth('2027-02', 'февраль 2027');
const february = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  titles: [...document.querySelectorAll('.rows .row-title')].map(e => e.textContent),
  total: document.querySelector('.list-foot strong').textContent
}))()`);
check('в феврале одна строка «Подписка»', february.rows === 1 && february.titles[0] === 'Подписка',
  `${february.rows}: ${february.titles.join(', ')}`);
check('итог февраля 1 000 ₽', norm(february.total).includes('1 000'), norm(february.total));

await selectMonth('2027-03', 'март 2027');
check('в марте пусто — серия не задела лишний месяц',
  (await evaluate(`document.querySelectorAll('.rows .row').length`)) === 0);

await selectMonth('2026-12', 'декабрь 2026');
const backToDec = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  total: document.querySelector('.list-foot strong').textContent,
  hasSubscription: [...document.querySelectorAll('.rows .row-title')].some(e => e.textContent === 'Подписка'),
  foot: document.querySelector('.foot').textContent
}))()`);
check('в декабре снова 10 трат', backToDec.rows === 10, `строк: ${backToDec.rows}`);
check('итог декабря 77 834,50 ₽', norm(backToDec.total).includes('77 834,50'), norm(backToDec.total));
check('«Подписка» есть и в декабре', backToDec.hasSubscription === true);
check('итог по 6 месяцам 80 334,50 ₽', norm(backToDec.foot).includes('80 334,50'), norm(backToDec.foot).slice(0, 140));

/* 10. Перезагрузка: вся серия и выбранный месяц сохраняются */

const reloaded = once('Page.loadEventFired');
await send('Page.reload');
await reloaded;
await waitFor(`!!document.querySelector('.stat .value')`);

const afterReload = await evaluate(`(() => ({
  month: document.querySelector('.month-select select').value,
  rows: document.querySelectorAll('.rows .row').length,
  total: document.querySelector('.list-foot strong').textContent,
  storage: (() => {
    try {
      const v = localStorage.getItem('reqfee.sqlite.v1') || '';
      return { len: v.length, header: atob(v.slice(0, 24)) };
    } catch (e) { return { len: -1, header: String(e) }; }
  })()
}))()`);
check('после перезагрузки выбран декабрь', afterReload.month === '2026-12', afterReload.month);
check('после перезагрузки 10 трат', afterReload.rows === 10, `строк: ${afterReload.rows}`);
check('в localStorage лежит файл SQLite', afterReload.storage.header.startsWith('SQLite format 3'),
  `len=${afterReload.storage.len}`);
check('январь после перезагрузки: 2 траты', (await (async () => {
  await selectMonth('2027-01', 'январь 2027');
  return evaluate(`document.querySelectorAll('.rows .row').length`);
})()) === 2);
check('февраль после перезагрузки: 1 трата', (await (async () => {
  await selectMonth('2027-02', 'февраль 2027');
  return evaluate(`document.querySelectorAll('.rows .row').length`);
})()) === 1);

/* 11. Удаление и отмена в феврале */

await evaluate(`(() => { document.querySelector('.rows .row .row-del').click(); return true; })()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 0`);
check('удаление в феврале оставило пустой список', (await evaluate(`document.querySelector('.rows .row')`)) === null);
check('показан тост с отменой',
  /Отменить/.test(await evaluate(`(document.querySelector('.toast') || {}).textContent || ''`)));

await evaluate(`(() => { document.querySelector('.toast button').click(); return true; })()`);
await waitFor(`document.querySelectorAll('.rows .row').length === 1`);
const afterUndo = await evaluate(`(() => ({
  rows: document.querySelectorAll('.rows .row').length,
  total: document.querySelector('.list-foot strong').textContent,
  toast: !!document.querySelector('.toast'),
  decOption: document.querySelectorAll('.month-select option')[0].textContent.replace(/\\u00a0/g, ' ')
}))()`);
check('отмена вернула строку в февраль', afterUndo.rows === 1);
check('итог февраля снова 1 000 ₽', norm(afterUndo.total).includes('1 000'), norm(afterUndo.total));
check('тост исчез', afterUndo.toast === false);
check('декабрь не пострадал', afterUndo.decOption.includes('77 834,50'), afterUndo.decOption.trim());

/* 12. Последний месяц: ползунок упирается в 1 месяц */

await selectMonth('2027-05', 'май 2027');
const may = await evaluate(`(() => {
  const s = document.querySelector('#f-months');
  return {
    rows: document.querySelectorAll('.rows .row').length,
    min: s.min,
    max: s.max,
    disabled: s.disabled,
    badge: document.querySelector('.slider-value').textContent.trim(),
    preview: !!document.querySelector('.range-preview')
  };
})()`);
check('в мае ползунок 1..1 и заблокирован', may.min === '1' && may.max === '1' && may.disabled === true,
  `${may.min}..${may.max}, disabled=${may.disabled}`);
check('в мае превью скрыто', may.preview === false);
check('бейдж мая: «1 месяц»', may.badge === '1 месяц', may.badge);

/* 13. Ошибки JS и сеть */

check('нет исключений JS', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));
check('нет ошибок в консоли', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

const external = networkUrls.filter((u) => /^(https?|wss?):/i.test(u));
check('страница не ходит в сеть', external.length === 0, external.slice(0, 3).join(' | ') || `сетевых запросов: 0, локальных: ${networkUrls.length}`);

console.log(`\n${failures === 0 ? 'ВСЁ ОК' : 'ПРОВАЛОВ: ' + failures}`);
shutdown(failures === 0 ? 0 : 1);
