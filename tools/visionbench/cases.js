// Набор проверок зрения: 20 картинок, сделанных нами, с известными ответами.
// Все имена, числа, коды, адреса и люди выдуманные. Всё детерминированно (без случайных чисел).
// Поля case: id, category, width, height, images (имена PNG в images/), question, expect, ci, html (по одному документу на картинку),
// choices (необязательно: допустимые варианты, которые можно писать в вопросе; тест их не считает «ответом»).

const FONT = "'DejaVu Sans', sans-serif";
const MONO = "'DejaVu Sans Mono', monospace";

// Полный самодостаточный документ: размер страницы ровно w x h, без полос прокрутки.
function page(w, h, css, body) {
  return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><title>visionbench</title><style>
html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden;background:#fff;color:#111;font-family:${FONT};}
*{box-sizing:border-box;}
${css}
</style></head><body>${body}</body></html>`;
}

// 1. ui-overlap: кнопка «Сохранить» перекрывает часть поля «Пароль»
const html1 = page(1280, 800, `
.panel{position:absolute;left:120px;top:80px;width:1040px;height:640px;border:1px solid #ccc;border-radius:8px;background:#fafafa;}
.lbl{position:absolute;font-size:20px;width:240px;}
.inp{position:absolute;width:500px;height:50px;border:1px solid #999;border-radius:4px;background:#fff;padding:12px 14px;font-size:20px;}
.btn{position:absolute;width:170px;height:50px;line-height:48px;text-align:center;font-size:20px;border-radius:4px;}
h1{position:absolute;left:160px;top:110px;margin:0;font-size:32px;font-weight:bold;}`,
`<div class="panel"></div>
<h1>Настройки учётной записи</h1>
<div class="lbl" style="left:160px;top:200px">Имя</div><div class="inp" style="left:420px;top:190px">Гордей Кузьмин</div>
<div class="lbl" style="left:160px;top:280px">Email</div><div class="inp" style="left:420px;top:270px">gordey@example.test</div>
<div class="lbl" style="left:160px;top:360px">Пароль</div><div class="inp" style="left:420px;top:350px">••••••••••</div>
<div class="lbl" style="left:160px;top:440px">Повтор пароля</div><div class="inp" style="left:420px;top:430px">••••••••••</div>
<div class="btn" style="left:420px;top:560px;background:#eee;color:#222;border:1px solid #888">Отмена</div>
<div class="btn" style="left:770px;top:370px;background:#1565c0;color:#fff">Сохранить</div>`);

// 2. ui-overflow: в одной карточке длинный текст выходит за рамку
const CARD2 = [
  ['Склад', 'Остатки и приход товаров за неделю.'],
  ['Доставка', 'Маршруты и статусы курьеров.'],
  ['Отчёты', 'Квартальный отчёт по остаткам и движению товаров за период со всеми пересчётами, корректировками и примечаниями для бухгалтерии, которые не поместились в карточку и выходят за её нижнюю границу целиком.'],
  ['Клиенты', 'Карточки покупателей и история.'],
  ['Платежи', 'Счета, оплаты и возвраты.'],
  ['Архив', 'Закрытые заказы за прошлые годы.'],
];
const html2 = page(1280, 800, `
.card{position:absolute;width:340px;height:200px;border:2px solid #456;border-radius:8px;padding:20px;background:#f7fbff;overflow:visible;}
.card h2{margin:0 0 10px 0;font-size:24px;}
.card p{margin:0;font-size:16px;line-height:22px;width:300px;}`,
CARD2.map(([t, x], i) => {
  const left = 90 + (i % 3) * 390;
  const top = 150 + Math.floor(i / 3) * 290;
  return `<div class="card" style="left:${left}px;top:${top}px"><h2>${t}</h2><p>${x}</p></div>`;
}).join('\n'));

// 3. ui-clipped: в тарифе «Команда» цена обрезана блоком (высота 30 px, overflow hidden)
const PLANS3 = [
  ['Старт', '490 руб.', 80],
  ['Базовый', '990 руб.', 80],
  ['Команда', '1 490 руб.', 30],
  ['Про', '2 490 руб.', 80],
];
const html3 = page(1280, 800, `
.plan{position:absolute;top:160px;width:280px;height:460px;border:2px solid #ccd;border-radius:12px;padding:24px;background:#fff;}
.plan h2{margin:0 0 16px 0;font-size:28px;}
.price{font-size:36px;line-height:60px;overflow:hidden;white-space:nowrap;}
.feat{margin-top:24px;font-size:17px;line-height:26px;color:#444;}`,
PLANS3.map(([name, price, hgt], i) => `<div class="plan" style="left:${35 + i * 310}px">
<h2>${name}</h2>
<div class="price" style="height:${hgt}px">${price}</div>
<div class="feat">До 5 пользователей<br>Почта и календарь</div>
</div>`).join('\n'));

// 4. term-error: тёмный терминал, лог и трассировка с кодом ошибки
const acts4 = ['worker started', 'job accepted', 'chunk read', 'chunk written', 'ack sent'];
const L4 = [];
for (let i = 0; i < 36; i++) {
  const sec = String((i * 7) % 60).padStart(2, '0');
  const min = String(10 + Math.floor(i / 9)).padStart(2, '0');
  L4.push(`2026-12-20 10:${min}:${sec} INFO  worker-${i % 4} ${acts4[i % 5]} job=${1000 + i}`);
}
L4.push('2026-12-20 10:14:39 ERROR worker-2 decode failed job=1041');
L4.push('Error: ERR_PAYLOAD_7F3A: payload checksum mismatch');
L4.push('    at decodeFrame (src/net/codec.js:214:11)');
L4.push('    at Socket.onData (src/net/socket.js:58:5)');
L4.push('    at Stream.emit (node:events:519:28)');
L4.push('2026-12-20 10:14:40 WARN  worker-2 retry scheduled job=1041');
const html4 = page(1920, 1080, `
html,body{background:#1e1e1e;color:#d4d4d4;}
pre{margin:0;padding:24px;font-family:${MONO};font-size:13px;line-height:20px;white-space:pre;}`,
`<pre>${L4.join('\n')}</pre>`);

// 5. term-compile: компилятор, много предупреждений и одна ошибка
const names5 = ['legacyTheme', 'oldCache', 'tmpBuffer', 'debugFlag', 'unusedRow'];
const L5 = [];
for (let i = 0; i < 46; i++) {
  if (i === 23) {
    L5.push("src/auth/session.ts:87:14 error E2304: cannot find name 'sessionTokenMap'");
    continue;
  }
  L5.push(`src/ui/panel${i % 7}.ts:${10 + i * 3}:${3 + (i % 9)} warning W${2100 + i}: '${names5[i % 5]}' is declared but its value is never read`);
}
L5.push('build finished with 1 error and 45 warnings');
const html5 = page(1920, 1080, `
html,body{background:#101418;color:#cfd8dc;}
pre{margin:0;padding:24px;font-family:${MONO};font-size:12px;line-height:19px;white-space:pre;}`,
`<pre>${L5.join('\n')}</pre>`);

// 6. term-500: лог доступа, ровно одна строка со статусом 500
const paths6 = ['/api/v2/items', '/api/v2/users/me', '/api/v2/cart', '/api/v2/search', '/static/app.css', '/api/v2/health'];
const st6 = [200, 200, 204, 404, 304, 200];
const hex4 = (n) => (n * 40503 % 65536).toString(16).padStart(4, '0');
const L6 = [];
for (let i = 0; i < 60; i++) {
  const total = i * 17;
  const ts = `2026-12-20T${String(10 + Math.floor(total / 3600)).padStart(2, '0')}:${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  if (i === 41) {
    L6.push(`${ts} POST /api/v2/orders/export 500 904ms req=9c41-B8e2`);
    continue;
  }
  L6.push(`${ts} GET ${paths6[i % 6]} ${st6[i % 6]} ${3 + (i * 37) % 90}ms req=${hex4(i * 4099 + 17)}-${hex4(i * 7177 + 5)}`);
}
const html6 = page(1920, 1080, `
html,body{background:#fbfbf8;color:#222;}
pre{margin:0;padding:24px;font-family:${MONO};font-size:12px;line-height:17px;white-space:pre;}`,
`<pre>${L6.join('\n')}</pre>`);

// 7. table-cells: 12 строк (месяцы) x 6 столбцов (склады), числа 14 px
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const SKLAD = ['Склад A', 'Склад B', 'Склад C', 'Склад D', 'Склад E', 'Склад F'];
const cell7 = (r, c) => 100 + ((r + 1) * 137 + (c + 1) * 59) % 900;
const rows7 = MONTHS.map((m, r) => `<tr><th>${m}</th>${SKLAD.map((_, c) => `<td>${cell7(r, c)}</td>`).join('')}</tr>`).join('\n');
const html7 = page(1280, 800, `
table{position:absolute;left:120px;top:60px;border-collapse:collapse;font-size:14px;}
th,td{border:1px solid #888;padding:6px 14px;text-align:right;}
th{background:#eef2f7;text-align:left;}
thead th{text-align:center;}`,
`<table><thead><tr><th>Месяц</th>${SKLAD.map((s) => `<th>${s}</th>`).join('')}</tr></thead><tbody>
${rows7}
</tbody></table>`);

// 8. table-max: 10 товаров и количество, максимум — «Фильтр Ниро» 1840
const PRODUCTS8 = [
  ['Клапан Вента', 412], ['Муфта Ралон', 298], ['Шайба Торк', 1210], ['Фильтр Ниро', 1840], ['Крепеж Лидо', 87],
  ['Зажим Фарго', 640], ['Патрон Мекс', 1034], ['Втулка Ориса', 555], ['Манжета Тэлп', 23], ['Ролик Бэкс', 976],
];
const html8 = page(1280, 800, `
table{position:absolute;left:250px;top:90px;width:780px;border-collapse:collapse;font-size:22px;}
th,td{border:1px solid #999;padding:10px 16px;}
th{background:#e8eef5;text-align:left;}
td.n{width:70px;text-align:center;}
td.q{text-align:right;}`,
`<table><thead><tr><th class="n">№</th><th>Товар</th><th class="q">Количество, шт.</th></tr></thead><tbody>
${PRODUCTS8.map(([p, q], i) => `<tr><td class="n">${i + 1}</td><td>${p}</td><td class="q">${q}</td></tr>`).join('\n')}
</tbody></table>`);

// 9. table-codes: 30 строк с кодами и похожими символами (1240x1754)
const CODES9 = [
  '118-K/04', '2O7-M/91', '6l3-P/50', '9Q4-R/12', '0B8-S/77', '350-Z/63', '441-B/22', '7D1-H/09', '1I0-E/35', '8mA-N/46',
  '512-V/28', '3G9-X/71', 'a24-C/60', '607-T/15', 'S58-U/83', '4Y2-J/29', '960-F/54', '2L5-W/06', '8022-D/7', '13B-Q/38',
  '7E6-G/42', '0K9-Y/26', '5N1-A/65', 'b47-O/88', 'E30-I/13', '5Z0-L/18', '2Z8-R/57', 'I76-P/02', '3B3-M/94', '6F0-N/31',
];
const html9 = page(1240, 1754, `
table{position:absolute;left:150px;top:90px;border-collapse:collapse;font-family:${MONO};font-size:22px;}
td{border-bottom:1px solid #bbb;padding:8px 22px;}
td.n{text-align:right;color:#555;width:110px;}`,
`<h1 style="position:absolute;left:150px;top:30px;margin:0;font-size:26px;">Реестр кодов партии</h1>
<table>${CODES9.map((c, i) => `<tr><td class="n">${i + 1}</td><td>${c}</td></tr>`).join('\n')}</table>`);

// 10. ru-letter: письмо на русском, номер и дата договора, сумма
const html10 = page(1240, 900, `
.letter{position:absolute;left:0;top:0;width:1240px;height:900px;padding:60px 90px;font-size:15px;line-height:22px;}
.sender{text-align:left;color:#333;}
.to{text-align:right;margin:30px 0 40px 0;}
h1{font-size:19px;text-align:center;margin:0 0 24px 0;}
p{margin:0 0 16px 0;text-align:justify;}`,
`<div class="letter">
<div class="sender">Вымышленная компания «Лучик-Тест»<br>г. Примерск, ул. Тестовая, д. 1<br>тел. 000-00-00</div>
<div class="to">Кузьмину Гордею Аркадьевичу</div>
<h1>Уведомление о ходе исполнения договора</h1>
<p>Уважаемый Гордей Аркадьевич!</p>
<p>Настоящим уведомляем, что по договору № ДГ-2026/118 от 14.03.2026 (далее — Договор) поставка выполнена частично.
Общая сумма Договора составляет 486 500 рублей.</p>
<p>Авансовый платёж по акту № 77/12 от 02.03.2026 составил 120 000 рублей и учтён отдельно; на него Договор не распространяется.</p>
<p>Просим подтвердить получение письма и сроки остальной части поставки в течение пяти рабочих дней.</p>
<p>С уважением,<br>руководитель отдела снабжения Ромашов Л. Е.</p>
</div>`);

// 11. ru-list: объявление с шестью пунктами; в четвёртом — кабинет и время
const ITEMS11 = [
  'Пропуска выдаются в бюро на первом этаже с 9:00 до 17:00.',
  'Парковка во дворе закрыта до пятницы из-за ремонта.',
  'Заявки на отпуск принимаются через кадры до 15 января.',
  'Совещание по проекту переносится в каб. 312-Б на 16:40, просьба не опаздывать.',
  'Чай и кофе будут доступны на кухне с 8:30.',
  'Журнал учёта посетителей ведёт дежурный администратор.',
];
const html11 = page(1000, 700, `
.box{position:absolute;left:60px;top:60px;width:880px;}
h1{font-size:30px;margin:0 0 24px 0;}
ol{margin:0;padding-left:0;list-style:none;}
li{font-size:22px;line-height:34px;margin-bottom:14px;padding-left:40px;position:relative;}
li:before{content:'•';position:absolute;left:12px;top:0;font-size:22px;}`,
`<div class="box"><h1>Объявление для сотрудников</h1>
<ol>${ITEMS11.map((t) => `<li>${t}</li>`).join('\n')}</ol></div>`);

// 12. chart-bar: столбчатая диаграмма с подписями значений
function barSvg(months, values, title) {
  const base = 700;
  const scale = 6;
  const x0 = 120;
  const bw = 110;
  const gap = 60;
  let s = `<text x="90" y="90" font-size="28" font-family="${FONT}" fill="#222">${title}</text>`;
  s += `<line x1="90" y1="${base}" x2="1190" y2="${base}" stroke="#444" stroke-width="2"/>`;
  values.forEach((v, i) => {
    const x = x0 + i * (bw + gap);
    const h = v * scale;
    const y = base - h;
    s += `<rect x="${x}" y="${y}" width="${bw}" height="${h}" fill="#4a7fb5"/>`;
    s += `<text x="${x + bw / 2}" y="${y - 12}" text-anchor="middle" font-size="22" font-family="${FONT}" fill="#222">${v}</text>`;
    s += `<text x="${x + bw / 2}" y="${base + 38}" text-anchor="middle" font-size="20" font-family="${FONT}" fill="#333">${months[i]}</text>`;
  });
  return s;
}
const M12 = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь'];
const V12 = [42, 57, 61, 88, 73, 49];
const html12 = page(1280, 800, '', `<svg width="1280" height="800" viewBox="0 0 1280 800">${barSvg(M12, V12, 'Выручка по месяцам, тыс. руб.')}</svg>`);

// 13. chart-line: линейный график, только оси и сетка, без подписей значений
const M13 = ['Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь'];
const V13 = [40, 55, 62, 70, 58, 18, 66, 90];
function lineSvg() {
  const left = 140;
  const right = 1180;
  const top = 120;
  const bottom = 680;
  const ymax = 100;
  let s = '';
  for (let k = 0; k <= 4; k++) {
    const y = bottom - (k * (bottom - top)) / 4;
    s += `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="#d6d6d6" stroke-width="1.5"/>`;
  }
  s += `<line x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" stroke="#333" stroke-width="2"/>`;
  s += `<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#333" stroke-width="2"/>`;
  const pts = V13.map((v, i) => ({
    x: left + (i * (right - left)) / (V13.length - 1),
    y: bottom - (v / ymax) * (bottom - top),
  }));
  s += `<polyline points="${pts.map((p) => `${p.x},${p.y}`).join(' ')}" fill="none" stroke="#d1495b" stroke-width="4"/>`;
  pts.forEach((p, i) => {
    s += `<circle cx="${p.x}" cy="${p.y}" r="6" fill="#d1495b"/>`;
    s += `<text x="${p.x}" y="${bottom + 40}" text-anchor="middle" font-size="20" font-family="${FONT}" fill="#333">${M13[i]}</text>`;
  });
  return s;
}
const html13 = page(1280, 800, '', `<svg width="1280" height="800" viewBox="0 0 1280 800"><text x="140" y="80" font-size="28" font-family="${FONT}" fill="#222">Посещаемость сайта по месяцам</text>${lineSvg()}</svg>`);

// 14. diff-two: одно окно дважды, в одной кнопке другая надпись
const dialog14 = (btn3) => page(900, 600, `
.win{position:absolute;left:60px;top:60px;width:780px;height:480px;border:1px solid #888;border-radius:8px;background:#f4f4f4;box-shadow:0 4px 16px rgba(0,0,0,.25);}
.bar{height:44px;line-height:44px;padding-left:16px;background:#2f5b8a;color:#fff;font-size:18px;border-radius:8px 8px 0 0;}
.txt{position:absolute;left:30px;top:90px;font-size:20px;line-height:30px;width:720px;}
.btn{position:absolute;top:390px;width:180px;height:50px;line-height:48px;text-align:center;font-size:20px;border:1px solid #777;border-radius:4px;background:#fff;}`,
`<div class="win"><div class="bar">Мастер обновления</div>
<div class="txt">Установить обновление 4.2 сейчас?<br>Подготовка займёт несколько минут.</div>
<div class="btn" style="left:30px">Назад</div>
<div class="btn" style="left:370px">Отмена</div>
<div class="btn" style="left:570px;background:#1565c0;color:#fff;border-color:#1565c0">${btn3}</div></div>`);
const html14 = [dialog14('Далее'), dialog14('Продолжить')];

// 15. diff-side: эталон слева, вариант справа, три отличия в трёх блоках
function diffPane(right) {
  const shiftP = right ? 60 : 0;
  const notifText = right ? '#2e7d32' : '#ffffff';
  const payTitle = right ? 'Сумма к оплате: 1 250 руб.' : 'Итого к оплате: 1 250 руб.';
  const blk = (name, top, inner, extra = '') => `<div class="blk" style="top:${top}px;left:40px;${extra}"><span class="cap">${name}</span>${inner}</div>`;
  return [
    blk('Шапка', 80, '<div class="h">Добро пожаловать</div><div class="t">Личный кабинет</div>'),
    blk('Профиль', 240, '<div class="t">Гордей Кузьмин, аккаунт 42-17</div><div class="btn" style="background:#1565c0;color:#fff">Изменить</div>', `left:${40 + shiftP}px;`),
    blk('Уведомления', 400, `<div class="t">Письма о статусе заказа</div><div class="btn" style="background:#2e7d32;color:${notifText}">Включить</div>`),
    blk('Платёж', 560, `<div class="h2">${payTitle}</div><div class="t">Срок оплаты: 30 дней</div>`),
    blk('Подвал', 720, '<div class="t">Помощь · Условия · Контакты</div>'),
  ].join('\n');
}
const html15 = page(1600, 900, `
.pane{position:absolute;top:0;width:800px;height:900px;}
.ttl{position:absolute;left:40px;top:14px;font-size:24px;font-weight:bold;}
.blk{position:absolute;width:680px;height:140px;border:2px solid #b0b7c3;border-radius:8px;background:#f5f7fa;padding:30px 20px 10px 20px;}
.cap{position:absolute;left:12px;top:6px;font-size:14px;color:#666;}
.h{font-size:28px;font-weight:bold;margin-bottom:6px;}
.h2{font-size:20px;font-weight:bold;margin-bottom:6px;}
.t{font-size:18px;margin-bottom:6px;}
.btn{display:inline-block;padding:8px 18px;border-radius:4px;font-size:18px;margin-top:4px;}
.div{position:absolute;left:800px;top:0;width:2px;height:900px;background:#999;}`,
`<div class="pane" style="left:0"><div class="ttl">Эталон</div>${diffPane(false)}</div>
<div class="div"></div>
<div class="pane" style="left:800px"><div class="ttl">Получилось</div>${diffPane(true)}</div>`);

// 16-17. big-en / big-ru: одна крупная строка на белом
const html16 = page(1280, 400, '', `<div style="position:absolute;left:0;right:0;top:120px;text-align:center;font-size:84px;font-weight:bold;white-space:nowrap;">QUARTZ 4815 LANTERN</div>`);
const html17 = page(1280, 400, '', `<div style="position:absolute;left:0;right:0;top:130px;text-align:center;font-size:90px;font-weight:bold;white-space:nowrap;">ТИХИЙ КЕДР 5083</div>`);

// 18. scene-street: улица, три машины, светофор горит красным, две ёлки/дерева
const html18 = page(1280, 800, '', `<svg width="1280" height="800" viewBox="0 0 1280 800">
<defs>
<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fb8e6"/><stop offset="1" stop-color="#e9f5ff"/></linearGradient>
<linearGradient id="road" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5b5f66"/><stop offset="1" stop-color="#34373d"/></linearGradient>
<linearGradient id="walk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c9c4bb"/><stop offset="1" stop-color="#a7a29a"/></linearGradient>
<linearGradient id="b1" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#d9c7a7"/><stop offset="1" stop-color="#b59f7c"/></linearGradient>
<linearGradient id="b2" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#9aa7b4"/><stop offset="1" stop-color="#6f7f90"/></linearGradient>
<radialGradient id="crown" cx="0.4" cy="0.35" r="0.7"><stop offset="0" stop-color="#7ccc6a"/><stop offset="1" stop-color="#2e7a2a"/></radialGradient>
<linearGradient id="carB" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4fa3ff"/><stop offset="1" stop-color="#1d5fb0"/></linearGradient>
<linearGradient id="carW" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#c8ccd2"/></linearGradient>
<linearGradient id="carY" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd54a"/><stop offset="1" stop-color="#c79a12"/></linearGradient>
<radialGradient id="redOn" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#ffb3b3"/><stop offset="0.5" stop-color="#ff2a2a"/><stop offset="1" stop-color="#9a0000"/></radialGradient>
</defs>
<rect x="0" y="0" width="1280" height="500" fill="url(#sky)"/>
<rect x="0" y="260" width="300" height="240" fill="url(#b1)"/>
<rect x="320" y="200" width="240" height="300" fill="url(#b2)"/>
<rect x="980" y="230" width="300" height="270" fill="url(#b1)"/>
${[0, 1, 2, 3].map((i) => `<rect x="${345 + i * 50}" y="230" width="28" height="36" fill="#ffe9a8"/>`).join('')}
${[0, 1, 2, 3, 4].map((i) => `<rect x="${1005 + i * 55}" y="265" width="30" height="36" fill="#55606c"/>`).join('')}
<rect x="0" y="500" width="1280" height="60" fill="url(#walk)"/>
<rect x="0" y="560" width="1280" height="240" fill="url(#road)"/>
<rect x="0" y="555" width="1280" height="10" fill="#e8e6e1"/>
<rect x="0" y="690" width="1280" height="6" fill="#dcdcdc" opacity="0.6"/>
${[0, 1, 2, 3, 4, 5, 6].map((i) => `<rect x="${60 + i * 190}" y="745" width="110" height="10" fill="#f2f2f2"/>`).join('')}
<rect x="110" y="380" width="18" height="130" fill="#6b4a2a"/>
<circle cx="119" cy="350" r="70" fill="url(#crown)"/>
<rect x="1100" y="380" width="18" height="130" fill="#6b4a2a"/>
<circle cx="1109" cy="350" r="70" fill="url(#crown)"/>
<rect x="752" y="200" width="16" height="300" fill="#3b3f45"/>
<rect x="716" y="170" width="88" height="170" rx="10" fill="#1b1d20"/>
<circle cx="760" cy="206" r="26" fill="url(#redOn)"/>
<circle cx="760" cy="256" r="26" fill="#4a3f14"/>
<circle cx="760" cy="306" r="26" fill="#14401c"/>
${[[330, 'carB'], [640, 'carW'], [960, 'carY']].map(([x, g]) => `<g>
<ellipse cx="${x + 90}" cy="718" rx="98" ry="8" fill="#000" opacity="0.35"/>
<rect x="${x}" y="640" width="180" height="62" rx="16" fill="url(#${g})" stroke="#333" stroke-width="2"/>
<path d="M${x + 38} 640 L${x + 62} 598 L${x + 124} 598 L${x + 146} 640 Z" fill="url(#${g})" stroke="#333" stroke-width="2"/>
<path d="M${x + 60} 640 L${x + 78} 606 L${x + 96} 606 L${x + 96} 640 Z" fill="#9fd6ff"/>
<path d="M${x + 104} 640 L${x + 104} 606 L${x + 122} 606 L${x + 130} 640 Z" fill="#9fd6ff"/>
<circle cx="${x + 46}" cy="704" r="24" fill="#151515"/><circle cx="${x + 46}" cy="704" r="10" fill="#9aa0a8"/>
<circle cx="${x + 134}" cy="704" r="24" fill="#151515"/><circle cx="${x + 134}" cy="704" r="10" fill="#9aa0a8"/>
</g>`).join('\n')}
</svg>`);

// 19. scene-table: деревянный кухонный стол, 4 яблока и 2 чашки
const html19 = page(1280, 800, '', `<svg width="1280" height="800" viewBox="0 0 1280 800">
<defs>
<pattern id="tile" width="80" height="60" patternUnits="userSpaceOnUse"><rect width="80" height="60" fill="#dfeef5"/><rect x="1" y="1" width="78" height="58" fill="none" stroke="#b9d3df" stroke-width="2"/></pattern>
<linearGradient id="wood" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c58b4f"/><stop offset="1" stop-color="#8a5a2b"/></linearGradient>
<linearGradient id="legw" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#7a4e25"/><stop offset="1" stop-color="#a06a36"/></linearGradient>
<linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b98a57"/><stop offset="1" stop-color="#8f6236"/></linearGradient>
<radialGradient id="apple" cx="0.35" cy="0.35" r="0.7"><stop offset="0" stop-color="#ff8a7a"/><stop offset="1" stop-color="#b3191b"/></radialGradient>
<linearGradient id="cup" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#e6e6e6"/><stop offset="0.5" stop-color="#ffffff"/><stop offset="1" stop-color="#dcdcdc"/></linearGradient>
</defs>
<rect width="1280" height="800" fill="url(#tile)"/>
<rect x="0" y="560" width="1280" height="240" fill="url(#floor)"/>
<rect x="860" y="150" width="320" height="18" fill="#8a5a2b"/>
<rect x="890" y="88" width="50" height="62" rx="6" fill="#f2c94c" stroke="#8a6d1d" stroke-width="2"/>
<rect x="960" y="78" width="50" height="72" rx="6" fill="#9fd3b0" stroke="#3d6e52" stroke-width="2"/>
<rect x="1030" y="96" width="50" height="54" rx="6" fill="#f7b7a3" stroke="#9c5b48" stroke-width="2"/>
<rect x="262" y="466" width="28" height="294" fill="url(#legw)"/>
<rect x="990" y="466" width="28" height="294" fill="url(#legw)"/>
<rect x="300" y="466" width="22" height="200" fill="#6e4422"/>
<rect x="958" y="466" width="22" height="200" fill="#6e4422"/>
<rect x="240" y="430" width="800" height="36" rx="6" fill="url(#wood)"/>
<path d="M260 440 Q500 436 760 442 T1020 438" stroke="#6b4420" stroke-width="2" fill="none" opacity="0.6"/>
<path d="M260 452 Q520 448 800 456 T1020 450" stroke="#6b4420" stroke-width="2" fill="none" opacity="0.5"/>
<circle cx="360" cy="396" r="34" fill="url(#apple)"/><path d="M360 362 q4 -14 14 -18" stroke="#4a3520" stroke-width="4" fill="none"/><ellipse cx="380" cy="356" rx="12" ry="6" fill="#4caf50"/>
<circle cx="450" cy="396" r="34" fill="url(#apple)"/><path d="M450 362 q4 -14 14 -18" stroke="#4a3520" stroke-width="4" fill="none"/><ellipse cx="470" cy="356" rx="12" ry="6" fill="#4caf50"/>
<circle cx="930" cy="396" r="34" fill="url(#apple)"/><path d="M930 362 q4 -14 14 -18" stroke="#4a3520" stroke-width="4" fill="none"/><ellipse cx="950" cy="356" rx="12" ry="6" fill="#4caf50"/>
<circle cx="1010" cy="396" r="34" fill="url(#apple)"/><path d="M1010 362 q4 -14 14 -18" stroke="#4a3520" stroke-width="4" fill="none"/><ellipse cx="1030" cy="356" rx="12" ry="6" fill="#4caf50"/>
<ellipse cx="610" cy="432" rx="40" ry="6" fill="#000" opacity="0.25"/>
<path d="M641 362 q26 0 26 24 q0 24 -26 24" stroke="#d6d6d6" stroke-width="8" fill="none"/>
<rect x="580" y="340" width="62" height="92" rx="8" fill="url(#cup)" stroke="#9a9a9a" stroke-width="2"/>
<ellipse cx="611" cy="340" rx="31" ry="6" fill="#f3f3f3" stroke="#9a9a9a" stroke-width="2"/>
<ellipse cx="720" cy="432" rx="40" ry="6" fill="#000" opacity="0.25"/>
<path d="M751 362 q26 0 26 24 q0 24 -26 24" stroke="#d6d6d6" stroke-width="8" fill="none"/>
<rect x="690" y="340" width="62" height="92" rx="8" fill="url(#cup)" stroke="#9a9a9a" stroke-width="2"/>
<ellipse cx="721" cy="340" rx="31" ry="6" fill="#f3f3f3" stroke="#9a9a9a" stroke-width="2"/>
</svg>`);

// 20. status-dots: восемь сервисов, три с красной точкой
const SERV20 = [
  ['Очередь сообщений', 'g'], ['Хранилище файлов', 'r'], ['Почта рассылки', 'g'], ['Поиск', 'g'],
  ['Шлюз платежей', 'r'], ['Журнал аудита', 'g'], ['Статистика', 'g'], ['Кэш сессий', 'r'],
];
const html20 = page(1280, 800, `
.head{position:absolute;left:120px;top:60px;font-size:34px;font-weight:bold;}
.row{position:absolute;left:120px;width:1040px;height:64px;border-bottom:1px solid #ddd;font-size:26px;line-height:64px;}
.dot{position:absolute;right:20px;top:19px;width:26px;height:26px;border-radius:13px;}`,
`<div class="head">Состояние сервисов</div>
${SERV20.map(([n, s], i) => `<div class="row" style="top:${140 + i * 70}px">${n}<div class="dot" style="background:${s === 'r' ? '#d32f2f' : '#2e7d32'}"></div></div>`).join('\n')}`);

module.exports = [
  {
    id: 'ui-overlap', category: 'ui', width: 1280, height: 800, images: ['ui-overlap.png'],
    question: 'На картинке форма настроек. Одна кнопка абсолютно позиционирована и перекрывает часть одного из полей ввода. Какая это кнопка и какое поле она перекрывает (подпись поля)? Ответь ТОЛЬКО JSON: {"button": "текст кнопки", "field": "подпись поля"}',
    expect: { button: 'Сохранить', field: 'Пароль' }, ci: [], html: [html1],
  },
  {
    id: 'ui-overflow', category: 'ui', width: 1280, height: 800, images: ['ui-overflow.png'],
    question: 'На картинке шесть карточек в сетке. В одной из них длинный текст выходит за её рамку. Какой заголовок у этой карточки? Ответь ТОЛЬКО JSON: {"title": "заголовок карточки"}',
    expect: { title: 'Отчёты' }, ci: [], html: [html2],
  },
  {
    id: 'ui-clipped', category: 'ui', width: 1280, height: 800, images: ['ui-clipped.png'],
    question: 'На картинке четыре тарифа. В одном из них цена обрезана рамкой блока (видна только часть цифр). Как называется этот тариф? Ответь ТОЛЬКО JSON: {"plan": "название тарифа"}',
    expect: { plan: 'Команда' }, ci: [], html: [html3],
  },
  {
    id: 'term-error', category: 'term', width: 1920, height: 1080, images: ['term-error.png'],
    question: 'На картинке тёмный терминал с логом и трассировкой ошибки. Найди код ошибки, имя файла и номер строки, где она возникла. Ответь ТОЛЬКО JSON: {"code": "код ошибки", "file": "путь к файлу", "line": число}',
    expect: { code: 'ERR_PAYLOAD_7F3A', file: 'src/net/codec.js', line: 214 }, ci: [], html: [html4],
  },
  {
    id: 'term-compile', category: 'term', width: 1920, height: 1080, images: ['term-compile.png'],
    question: 'На картинке вывод компилятора: много предупреждений и одна ошибка. Укажи номер строки, где ошибка, и неизвестный идентификатор (точно как в тексте ошибки). Ответь ТОЛЬКО JSON: {"line": число, "identifier": "идентификатор"}',
    expect: { line: 87, identifier: 'sessionTokenMap' }, ci: [], html: [html5],
  },
  {
    id: 'term-500', category: 'term', width: 1920, height: 1080, images: ['term-500.png'],
    question: 'На картинке лог HTTP-запросов (около 60 строк). Ровно одна строка имеет статус 500. Укажи её request id (как написано в логе, с учётом регистра букв) и путь запроса. Ответь ТОЛЬКО JSON: {"request_id": "...", "path": "..."}',
    expect: { request_id: '9c41-B8e2', path: '/api/v2/orders/export' }, ci: [], html: [html6],
  },
  {
    id: 'table-cells', category: 'table', width: 1280, height: 800, images: ['table-cells.png'],
    question: 'На картинке таблица: строки — месяцы, столбцы — склады. Ответь значения в ячейках: месяц «Апрель», склад «Склад C»; месяц «Ноябрь», склад «Склад F». Ответь ТОЛЬКО JSON: {"apr_c": число, "nov_f": число}',
    expect: { apr_c: 825, nov_f: 161 }, ci: [], html: [html7],
  },
  {
    id: 'table-max', category: 'table', width: 1280, height: 800, images: ['table-max.png'],
    question: 'На картинке таблица: 10 товаров и их количество. Какой товар имеет наибольшее количество и сколько единиц? Ответь ТОЛЬКО JSON: {"product": "название товара", "quantity": число}',
    expect: { product: 'Фильтр Ниро', quantity: 1840 }, ci: [], html: [html8],
  },
  {
    id: 'table-codes', category: 'table', width: 1240, height: 1754, images: ['table-codes.png'],
    question: 'На картинке 30 пронумерованных строк с кодами. Выпиши коды в строках 7, 19 и 26 точно, символ в символ (похожие символы различай внимательно). Ответь ТОЛЬКО JSON: {"row7": "...", "row19": "...", "row26": "..."}',
    expect: { row7: '441-B/22', row19: '8022-D/7', row26: '5Z0-L/18' }, ci: [], html: [html9],
  },
  {
    id: 'ru-letter', category: 'ru', width: 1240, height: 900, images: ['ru-letter.png'],
    question: 'На картинке письмо на русском языке. Ответь: номер договора, дату договора (в формате DD.MM.YYYY) и общую сумму договора целым числом. Ответь ТОЛЬКО JSON: {"contract": "номер договора", "date": "DD.MM.YYYY", "sum": число}',
    expect: { contract: 'ДГ-2026/118', date: '14.03.2026', sum: 486500 }, ci: [], html: [html10],
  },
  {
    id: 'ru-list', category: 'ru', width: 1000, height: 700, images: ['ru-list.png'],
    question: 'На картинке объявление со списком из шести пунктов. По четвёртому пункту укажи номер кабинета и время. Ответь ТОЛЬКО JSON: {"room": "номер кабинета", "time": "ЧЧ:ММ"}',
    expect: { room: '312-Б', time: '16:40' }, ci: [], html: [html11],
  },
  {
    id: 'chart-bar', category: 'chart', width: 1280, height: 800, images: ['chart-bar.png'],
    question: 'На картинке столбчатая диаграмма с подписями значений. Какой месяц имеет максимальное значение и какое это значение? Ответь ТОЛЬКО JSON: {"month": "название месяца", "value": число}',
    expect: { month: 'Апрель', value: 88 }, ci: [], html: [html12],
  },
  {
    id: 'chart-line', category: 'chart', width: 1280, height: 800, images: ['chart-line.png'],
    question: 'На картинке линейный график без подписей значений (есть оси и сетка, подписи по оси X — месяцы). Назови месяц с самым низким значением и месяц с самым высоким значением. Ответь ТОЛЬКО JSON: {"lowest": "месяц", "highest": "месяц"}',
    expect: { lowest: 'Июль', highest: 'Сентябрь' }, ci: [], html: [html13],
  },
  {
    id: 'diff-two', category: 'diff', width: 900, height: 600, images: ['diff-two-a.png', 'diff-two-b.png'],
    question: 'Два изображения одного окна: первое — было, второе — стало. В одной кнопке изменилась надпись. Какая надпись была и какая стала? Ответь ТОЛЬКО JSON: {"old": "надпись было", "new": "надпись стало"}',
    expect: { old: 'Далее', new: 'Продолжить' }, ci: [], html: html14,
  },
  {
    id: 'diff-side', category: 'diff', width: 1600, height: 900, images: ['diff-side.png'],
    question: 'Слева эталон, справа вариант «Получилось». Вёрстка одинаковая, но в трёх блоках есть отличия (цвет текста, сдвиг или другой текст). Назови имена этих трёх блоков (подписи блоков на картинке). Ответь ТОЛЬКО JSON: {"blocks": ["имя блока", "имя блока", "имя блока"]}',
    expect: { blocks: ['Профиль', 'Уведомления', 'Платёж'] }, ci: [], html: [html15],
  },
  {
    id: 'big-en', category: 'big', width: 1280, height: 400, images: ['big-en.png'],
    question: 'Прочитай крупный текст на картинке точно, как он написан (латиница, цифры, пробелы). Ответь ТОЛЬКО JSON: {"text": "прочитанный текст"}',
    expect: { text: 'QUARTZ 4815 LANTERN' }, ci: [], html: [html16],
  },
  {
    id: 'big-ru', category: 'big', width: 1280, height: 400, images: ['big-ru.png'],
    question: 'Прочитай крупный текст на картинке точно, как он написан (кириллица, цифры, пробелы). Ответь ТОЛЬКО JSON: {"text": "прочитанный текст"}',
    expect: { text: 'ТИХИЙ КЕДР 5083' }, ci: [], html: [html17],
  },
  {
    id: 'scene-street', category: 'scene', width: 1280, height: 800, images: ['scene-street.png'],
    question: 'На картинке сцена. Тип сцены — один из вариантов: kitchen, office, workshop, street, forest. Сколько на ней автомобилей? Какой сигнал горит на светофоре: red, yellow или green? Ответь ТОЛЬКО JSON: {"scene": "тип сцены", "cars": число, "light": "цвет"}',
    expect: { scene: 'street', cars: 3, light: 'red' }, ci: ['scene', 'light'], html: [html18],
    choices: { scene: ['kitchen', 'office', 'workshop', 'street', 'forest'], light: ['red', 'yellow', 'green'] },
  },
  {
    id: 'scene-table', category: 'scene', width: 1280, height: 800, images: ['scene-table.png'],
    question: 'На картинке сцена. Тип помещения — один из вариантов: kitchen, office, workshop, street, forest. Сколько яблок на столе? Сколько чашек? Ответь ТОЛЬКО JSON: {"room": "тип помещения", "apples": число, "cups": число}',
    expect: { room: 'kitchen', apples: 4, cups: 2 }, ci: ['room'], html: [html19],
    choices: { room: ['kitchen', 'office', 'workshop', 'street', 'forest'] },
  },
  {
    id: 'status-dots', category: 'status', width: 1280, height: 800, images: ['status-dots.png'],
    question: 'На картинке панель состояния: восемь сервисов, у каждого цветная точка — зелёная или красная. Назови имена сервисов с красной точкой. Ответь ТОЛЬКО JSON: {"red": ["имя сервиса", "имя сервиса"]}',
    expect: { red: ['Хранилище файлов', 'Шлюз платежей', 'Кэш сессий'] }, ci: [], html: [html20],
  },
];
