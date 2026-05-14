// ============================================================
// Модуль форматирования и парсинга для русской локали
// Все функции работают с конвертацией между внутренним форматом DuckDB
// и отображением в UI (русская локаль)
// ============================================================

// --- Названия месяцев на русском ---
const MONTHS_RU = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'
];

const MONTHS_RU_GENITIVE = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
];

// ============================================================
// ФОРМАТИРОВАНИЕ (из DuckDB → в UI)
// ============================================================

/**
 * Форматирует число в русскую локаль: 1234.56 → "1 234,56"
 */
function formatRussianNumber(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  if (isNaN(num)) return String(value);
  return num.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Форматирует число без десятичных, если целое: 1234 → "1 234"
 */
function formatRussianInteger(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(value);
  if (isNaN(num)) return String(value);
  return num.toLocaleString('ru-RU', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
}

/**
 * Форматирует дату из ISO формата в русскую локаль:
 * "2024-04-09" → "09.04.2024"
 * "2024-04-09T00:00:00.000Z" → "09.04.2024"
 */
function formatRussianDate(value) {
  if (!value) return '';

  let dateStr = String(value).trim();

  // Уже в формате ДД.ММ.ГГГГ
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(dateStr)) return dateStr;

  // ISO формат YYYY-MM-DD или YYYY-MM-DDTHH:mm...
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const parts = dateStr.split('-');
    const year = parts[0];
    const month = parts[1];
    const day = parts[2].split('T')[0].split(' ')[0];
    return `${day}.${month}.${year}`;
  }

  // Попробуем через Date.parse
  const date = new Date(dateStr);
  if (!isNaN(date.getTime())) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const yyyy = date.getFullYear();
    return `${dd}.${mm}.${yyyy}`;
  }

  return dateStr;
}

/**
 * Форматирует дату в формат "09 апреля 2024" для дерева дат
 */
function formatRussianDateLong(value) {
  if (!value) return '';

  let dateStr = String(value).trim();
  let year, month, day;

  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    const parts = dateStr.split('-');
    year = parseInt(parts[0]);
    month = parseInt(parts[1]) - 1;
    day = parseInt(parts[2].split('T')[0].split(' ')[0]);
  } else {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;
    year = date.getFullYear();
    month = date.getMonth();
    day = date.getDate();
  }

  return `${day} ${MONTHS_RU_GENITIVE[month]} ${year}`;
}

/**
 * Форматирует название месяца: 3 → "Март"
 */
function formatMonth(monthNum) {
  return MONTHS_RU[monthNum - 1] || String(monthNum);
}

/**
 * Универсальный форматировщик значения для отображения
 */
function formatValue(value, columnMetadata) {
  if (value === null || value === undefined) return '';

  if (!columnMetadata) return String(value);

  switch (columnMetadata.displayType) {
    case 'number':
      // Если целое число - без десятичных
      if (Number.isInteger(Number(value))) {
        return formatRussianInteger(value);
      }
      return formatRussianNumber(value);
    case 'date':
      return formatRussianDate(value);
    default:
      return String(value);
  }
}

// ============================================================
// ПАРСИНГ (из UI → в DuckDB)
// ============================================================

/**
 * Парсит русское число в стандартное число:
 * "1 234,56" → 1234.56
 * "1 234" → 1234
 */
function parseRussianNumber(value) {
  if (value === null || value === undefined || value === '') return null;

  const str = String(value).trim();

  // Удаляем пробелы (разделители тысяч), заменяем запятую на точку
  const normalized = str.replace(/\s/g, '').replace(',', '.');
  const num = parseFloat(normalized);

  return isNaN(num) ? null : num;
}

/**
 * Парсит русскую дату в ISO формат:
 * "09.04.2024" → "2024-04-09"
 * "9.4.2024" → "2024-04-09"
 */
function parseRussianDate(value) {
  if (!value) return null;

  let str = String(value).trim();

  // Уже ISO
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str;

  // ДД.ММ.ГГГГ
  const match = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (match) {
    const day = match[1].padStart(2, '0');
    const month = match[2].padStart(2, '0');
    const year = match[3];
    return `${year}-${month}-${day}`;
  }

  // Попробуем через Date.parse
  const date = new Date(str);
  if (!isNaN(date.getTime())) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  return null;
}

/**
 * Парсит ввод фильтра в зависимости от типа
 */
function parseFilterInput(input, filterType) {
  if (!input || input === '') return null;

  switch (filterType) {
    case 'numeric':
      return parseRussianNumber(input);
    case 'date':
    case 'date-tree':
      return parseRussianDate(input);
    default:
      return String(input);
  }
}

// ============================================================
// ДЕРЕВО ДАТ
// ============================================================

/**
 * Строит дерево дат из результатов DuckDB запроса
 * rows: [{ year, month, date, count }, ...]
 * date теперь всегда в формате "YYYY-MM-DD" (строка)
 */
function buildDateTree(rows) {
  const tree = {};

  rows.forEach(({ year, month, date, count }) => {
    // date теперь ВСЕГДА строка "YYYY-MM-DD" от strftime()
    if (!date || typeof date !== 'string' || date.length < 10) {
      console.warn('buildDateTree: invalid date', date);
      return;
    }

    const dateStr = date.substring(0, 10); // "YYYY-MM-DD"

    if (!tree[year]) {
      tree[year] = { count: 0, months: {} };
    }

    const monthStr = String(month).padStart(2, '0');
    if (!tree[year].months[monthStr]) {
      tree[year].months[monthStr] = { count: 0, dates: {} };
    }

    tree[year].months[monthStr].dates[dateStr] = count;
    tree[year].months[monthStr].count += count;
    tree[year].count += count;
  });

  return tree;
}

/**
 * Преобразует дерево в массив узлов для отображения
 */
function dateTreeToNodes(tree, selectedKeys = new Set()) {
  const nodes = [];

  Object.keys(tree)
    .sort((a, b) => b.localeCompare(a))  // Годы по убыванию
    .forEach(year => {
      const yearNode = {
        key: year,
        label: `${year} (${tree[year].count})`,
        count: tree[year].count,
        level: 'year',
        children: [],
        selected: selectedKeys.has(year),
        indeterminate: false,
      };

      Object.keys(tree[year].months)
        .sort((a, b) => b.localeCompare(a))  // Месяцы по убыванию
        .forEach(month => {
          const monthKey = `${year}-${month}`;
          const monthLabel = formatMonth(parseInt(month));

          const monthNode = {
            key: monthKey,
            label: `${monthLabel} (${tree[year].months[month].count})`,
            count: tree[year].months[month].count,
            level: 'month',
            children: [],
            selected: selectedKeys.has(monthKey),
            indeterminate: false,
          };

          Object.keys(tree[year].months[month].dates)
            .sort((a, b) => b.localeCompare(a))  // Даты по убыванию
            .forEach(date => {
              const dateLabel = formatRussianDate(date);

              const dateNode = {
                key: date,
                label: `${dateLabel} (${tree[year].months[month].dates[date]})`,
                count: tree[year].months[month].dates[date],
                level: 'date',
                children: null,
                selected: selectedKeys.has(date),
                indeterminate: false,
              };

              monthNode.children.push(dateNode);
            });

          yearNode.children.push(monthNode);
        });

      nodes.push(yearNode);
    });

  // Вычисляем indeterminate
  updateIndeterminate(nodes);

  return nodes;
}

/**
 * Рекурсивно вычисляет indeterminate состояние для узлов
 */
function updateIndeterminate(nodes) {
  nodes.forEach(node => {
    if (node.children && node.children.length > 0) {
      const allSelected = node.children.every(c => c.selected);
      const someSelected = node.children.some(c => c.selected || c.indeterminate);

      node.indeterminate = someSelected && !allSelected;
    }
  });
}

/**
 * Собирает все выбранные ключи (листья + родители)
 */
function collectSelectedKeys(nodes, selectedKeys = new Set()) {
  nodes.forEach(node => {
    if (node.selected) {
      selectedKeys.add(node.key);
    }
    if (node.children) {
      collectSelectedKeys(node.children, selectedKeys);
    }
  });
  return selectedKeys;
}

/**
 * При выборе узла дерева: выбирает/снимает всех потомков
 */
function toggleTreeNode(key, nodes, selectedKeys) {
  const node = findNode(nodes, key);
  if (!node) return;

  const isSelected = selectedKeys.has(key);

  if (isSelected) {
    // Снимаем выделение с узла и всех потомков
    selectedKeys.delete(key);
    if (node.children) {
      deselectChildren(node.children, selectedKeys);
    }
  } else {
    // Выделяем узел и всех потомков
    selectedKeys.add(key);
    if (node.children) {
      selectChildren(node.children, selectedKeys);
    }
  }

  return selectedKeys;
}

function findNode(nodes, key) {
  for (const node of nodes) {
    if (node.key === key) return node;
    if (node.children) {
      const found = findNode(node.children, key);
      if (found) return found;
    }
  }
  return null;
}

function selectChildren(children, selectedKeys) {
  children.forEach(child => {
    selectedKeys.add(child.key);
    if (child.children) {
      selectChildren(child.children, selectedKeys);
    }
  });
}

function deselectChildren(children, selectedKeys) {
  children.forEach(child => {
    selectedKeys.delete(child.key);
    if (child.children) {
      deselectChildren(child.children, selectedKeys);
    }
  });
}

// ============================================================
// УТИЛИТЫ
// ============================================================

/**
 * Экранирует значение для SQL LIKE запроса
 */
function escapeLike(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

// ============================================================
// ЭКСПОРТ (глобальная переменная для browser context)
// ============================================================

window.formatting = {
  formatRussianNumber,
  formatRussianInteger,
  formatRussianDate,
  formatRussianDateLong,
  formatMonth,
  formatValue,
  parseRussianNumber,
  parseRussianDate,
  parseFilterInput,
  buildDateTree,
  dateTreeToNodes,
  collectSelectedKeys,
  toggleTreeNode,
  escapeLike,
  MONTHS_RU,
  MONTHS_RU_GENITIVE,
};
