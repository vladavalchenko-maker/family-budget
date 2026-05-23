const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || './budget.db';

// Users who can use the bot
const ALLOWED_USERS = (process.env.ALLOWED_USERNAMES || '').split(',').map(u => u.trim().toLowerCase());

// Init DB
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    month TEXT NOT NULL,
    who TEXT NOT NULL,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    comment TEXT
  );

  CREATE TABLE IF NOT EXISTS balances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL,
    savings REAL DEFAULT 0,
    investments REAL DEFAULT 0,
    pds REAL DEFAULT 0,
    debt REAL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE(month)
  );

  CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month TEXT NOT NULL,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    UNIQUE(month, category)
  );
`);

// Categories
const EXPENSE_CATEGORIES = ['еда', 'вкусняшки', 'жкх', 'связь', 'транспорт', 'хозтовары', 'учеба', 'медицина', 'вб-озон', 'поездки', 'инвестиции', 'пдс', 'подарки', 'другое'];
const INCOME_SOURCES = ['зарплата игорь', 'фонд игорь', 'берингия', 'сабз', 'арктика', 'цветочки', 'другое влада', 'подарки'];

function getCurrentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function formatMonth(m) {
  const months = ['январь','февраль','март','апрель','май','июнь','июль','август','сентябрь','октябрь','ноябрь','декабрь'];
  const [y, mo] = m.split('-');
  return `${months[parseInt(mo)-1]} ${y}`;
}

function parseTransactions(text, who) {
  const lines = text.trim().split('\n');
  const results = [];
  const errors = [];

  for (const line of lines) {
    const trimmed = line.trim().toLowerCase();
    if (!trimmed) continue;

    // Match: category amount [comment]
    const match = trimmed.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*(.*)$/);
    if (!match) {
      errors.push(line);
      continue;
    }

    let [, cat, amountStr, comment] = match;
    const amount = parseFloat(amountStr.replace(',', '.'));
    cat = cat.trim();

    // Determine if income or expense
    const isIncome = INCOME_SOURCES.some(s => cat.includes(s) || s.includes(cat));
    const type = isIncome ? 'income' : 'expense';

    results.push({ cat, amount, comment: comment.trim(), type });
  }

  return { results, errors };
}

// Bot
const bot = new TelegramBot(TOKEN, { polling: true });

bot.on('message', (msg) => {
  const username = (msg.from.username || '').toLowerCase();
  const chatId = msg.chat.id;
  const text = msg.text || '';

  // Check allowed users
  if (ALLOWED_USERS.length > 0 && !ALLOWED_USERS.includes(username)) {
    bot.sendMessage(chatId, '⛔ У тебя нет доступа к этому боту.');
    return;
  }

  const who = msg.from.first_name || username;
  const month = getCurrentMonth();
  const date = new Date().toISOString().split('T')[0];

  // Commands
  if (text.startsWith('/start') || text.startsWith('/help')) {
    bot.sendMessage(chatId, `👋 Привет, ${who}!

*Как вносить траты:*
Просто пиши список, каждая трата на новой строке:
\`\`\`
еда 2500
транспорт 800
вкусняшки 350
\`\`\`

*Доходы* — так же:
\`\`\`
берингия 45000
зарплата игорь 120000
\`\`\`

*Остатки на счетах* (раз в месяц):
/накопления 450000
/инвестиции 230000
/пдс 50000
/долг 180000

*Другие команды:*
/итог — итоги текущего месяца
/план еда 15000 — установить план по категории
/удалить N — удалить последние N записей
/дашборд — ссылка на веб-дашборд`, { parse_mode: 'Markdown' });
    return;
  }

  if (text.startsWith('/накопления ') || text.startsWith('/инвестиции ') || 
      text.startsWith('/пдс ') || text.startsWith('/долг ')) {
    const parts = text.split(' ');
    const cmd = parts[0].slice(1);
    const amount = parseFloat(parts[1]);
    if (isNaN(amount)) { bot.sendMessage(chatId, '❌ Укажи сумму, например: /накопления 450000'); return; }
    
    const fieldMap = { накопления: 'savings', инвестиции: 'investments', пдс: 'pds', долг: 'debt' };
    const field = fieldMap[cmd];
    
    db.prepare(`INSERT INTO balances (month, ${field}, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(month) DO UPDATE SET ${field} = excluded.${field}, updated_at = excluded.updated_at`)
      .run(month, amount, new Date().toISOString());
    
    const labels = { savings: 'Накопления', investments: 'Инвестиции', pds: 'ПДС', debt: 'Долг' };
    bot.sendMessage(chatId, `✅ ${labels[field]}: ${amount.toLocaleString('ru')} ₽ обновлено`);
    return;
  }

  if (text.startsWith('/план ')) {
    const parts = text.slice(6).trim().split(' ');
    const amount = parseFloat(parts[parts.length - 1]);
    const cat = parts.slice(0, -1).join(' ').toLowerCase();
    if (isNaN(amount) || !cat) { bot.sendMessage(chatId, '❌ Например: /план еда 15000'); return; }
    
    db.prepare(`INSERT INTO plans (month, category, amount) VALUES (?, ?, ?)
      ON CONFLICT(month, category) DO UPDATE SET amount = excluded.amount`)
      .run(month, cat, amount);
    bot.sendMessage(chatId, `✅ План "${cat}": ${amount.toLocaleString('ru')} ₽`);
    return;
  }

  if (text.startsWith('/удалить')) {
    const n = parseInt(text.split(' ')[1]) || 1;
    const rows = db.prepare(`SELECT id FROM transactions WHERE who = ? ORDER BY id DESC LIMIT ?`).all(who, n);
    if (rows.length === 0) { bot.sendMessage(chatId, 'Нечего удалять'); return; }
    const ids = rows.map(r => r.id);
    db.prepare(`DELETE FROM transactions WHERE id IN (${ids.join(',')})`).run();
    bot.sendMessage(chatId, `🗑 Удалено ${rows.length} записей`);
    return;
  }

  if (text === '/итог') {
    const expenses = db.prepare(`SELECT category, SUM(amount) as total FROM transactions WHERE month = ? AND type = 'expense' GROUP BY category ORDER BY total DESC`).all(month);
    const incomes = db.prepare(`SELECT category, SUM(amount) as total FROM transactions WHERE month = ? AND type = 'income' GROUP BY category ORDER BY total DESC`).all(month);
    const totalExp = expenses.reduce((s, r) => s + r.total, 0);
    const totalInc = incomes.reduce((s, r) => s + r.total, 0);

    let msg = `📊 *${formatMonth(month)}*\n\n`;
    msg += `💚 *Доходы: ${totalInc.toLocaleString('ru')} ₽*\n`;
    for (const r of incomes) msg += `  ${r.category}: ${r.total.toLocaleString('ru')} ₽\n`;
    msg += `\n❤️ *Расходы: ${totalExp.toLocaleString('ru')} ₽*\n`;
    for (const r of expenses) msg += `  ${r.category}: ${r.total.toLocaleString('ru')} ₽\n`;
    msg += `\n💰 *Остаток: ${(totalInc - totalExp).toLocaleString('ru')} ₽*`;
    if (totalInc > 0) msg += `\n📈 Норма сбережений: ${Math.round((totalInc - totalExp) / totalInc * 100)}%`;

    bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' });
    return;
  }

  if (text === '/дашборд') {
    const url = process.env.DASHBOARD_URL || `http://localhost:${PORT}`;
    bot.sendMessage(chatId, `🌐 Дашборд: ${url}`);
    return;
  }

  // Parse transactions
  if (!text.startsWith('/')) {
    const { results, errors } = parseTransactions(text, who);
    
    if (results.length === 0) {
      bot.sendMessage(chatId, `❌ Не понял формат. Пиши так:\nеда 1500\nтранспорт 800`);
      return;
    }

    const insert = db.prepare(`INSERT INTO transactions (date, month, who, type, category, amount, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const r of results) {
      insert.run(date, month, who, r.type, r.cat, r.amount, r.comment);
    }

    const total = results.reduce((s, r) => s + r.amount, 0);
    let reply = `✅ Записано ${results.length} ${results.length === 1 ? 'запись' : 'записи'} на ${total.toLocaleString('ru')} ₽\n`;
    for (const r of results) {
      reply += `  ${r.type === 'income' ? '💚' : '❤️'} ${r.cat}: ${r.amount.toLocaleString('ru')} ₽\n`;
    }
    if (errors.length > 0) reply += `\n⚠️ Не распознал: ${errors.join(', ')}`;

    bot.sendMessage(chatId, reply);
  }
});

// Web dashboard
const app = express();
app.use(express.static(path.join(__dirname, 'web')));

app.get('/api/data', (req, res) => {
  const month = req.query.month || getCurrentMonth();
  
  const expenses = db.prepare(`SELECT category, SUM(amount) as total FROM transactions WHERE month = ? AND type = 'expense' GROUP BY category ORDER BY total DESC`).all(month);
  const incomes = db.prepare(`SELECT category, SUM(amount) as total FROM transactions WHERE month = ? AND type = 'income' GROUP BY category ORDER BY total DESC`).all(month);
  const plans = db.prepare(`SELECT category, amount FROM plans WHERE month = ?`).all(month);
  const balances = db.prepare(`SELECT * FROM balances WHERE month = ?`).get(month) || {};
  const daily = db.prepare(`SELECT date, SUM(amount) as total FROM transactions WHERE month = ? AND type = 'expense' GROUP BY date ORDER BY date`).all(month);
  
  // Last 6 months comparison
  const months = [];
  const d = new Date();
  for (let i = 5; i >= 0; i--) {
    const dd = new Date(d.getFullYear(), d.getMonth() - i, 1);
    months.push(`${dd.getFullYear()}-${String(dd.getMonth()+1).padStart(2,'0')}`);
  }
  const history = months.map(m => {
    const exp = db.prepare(`SELECT SUM(amount) as t FROM transactions WHERE month = ? AND type = 'expense'`).get(m);
    const inc = db.prepare(`SELECT SUM(amount) as t FROM transactions WHERE month = ? AND type = 'income'`).get(m);
    return { month: m, expenses: exp?.t || 0, income: inc?.t || 0 };
  });

  const totalExp = expenses.reduce((s, r) => s + r.total, 0);
  const totalInc = incomes.reduce((s, r) => s + r.total, 0);

  res.json({ month, expenses, incomes, plans, balances, daily, history, totalExp, totalInc });
});

app.get('/api/months', (req, res) => {
  const rows = db.prepare(`SELECT DISTINCT month FROM transactions ORDER BY month DESC LIMIT 12`).all();
  res.json(rows.map(r => r.month));
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
