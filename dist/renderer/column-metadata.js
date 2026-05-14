// ============================================================
// Метаданные колонок — единственный источник правды для отображения
// и форматирования колонок
// ============================================================

// --- Известные колонки с метаданными ---
const KNOWN_COLUMNS = {
  // Должники
  'The name of the debtor': {
    displayName: 'Должник',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Address of the debtor organization': {
    displayName: 'Адрес',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Actual address of the debtor organization': {
    displayName: 'Фактический адрес',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },

  // Исполнительные производства
  'The number of enforcement proceeding': {
    displayName: 'Номер ИП',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Date of the institution of proceeding': {
    displayName: 'Дата возбуждения',
    dbType: 'DATE',
    displayType: 'date',
    filterType: 'date-tree',
  },

  // Сводные производства
  'The total number of enforcement proceedings': {
    displayName: 'Номер сводного ИП',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },

  // Исполнительные документы
  'The executive document type': {
    displayName: 'Тип исп. документа',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Date of the executive document': {
    displayName: 'Дата исп. документа',
    dbType: 'DATE',
    displayType: 'date',
    filterType: 'date-tree',
  },
  'The number of executive document': {
    displayName: 'Номер исп. документа',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'The object of executive documents': {
    displayName: 'Требования исп. документа',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'The object of the execution': {
    displayName: 'Предмет исполнения',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },

  // Суммы
  'Amount due': {
    displayName: 'Сумма к оплате',
    dbType: 'DOUBLE',
    displayType: 'number',
    filterType: 'numeric',
  },
  'Debt remaining balance': {
    displayName: 'Остаток долга',
    dbType: 'DOUBLE',
    displayType: 'number',
    filterType: 'numeric',
  },

  // Отделы приставов
  'Departments of bailiffs': {
    displayName: 'Отдел судебных приставов',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Address of departments of bailiff': {
    displayName: 'Адрес ОСП',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },

  // ИНН (реальные имена из CSV)
  'Debtor TIN': {
    displayName: 'ИНН должника',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Debtor taxpayer identification number': {
    displayName: 'ИНН должника',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'TIN of the organization collector': {
    displayName: 'ИНН взыскателя',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
  'Taxpayer identification number of the organization collector': {
    displayName: 'ИНН взыскателя',
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
  },
};

// --- Колонки, которые точно являются датами ---
const DATE_COLUMNS = [
  'Date of the institution of proceeding',
  'Date of the executive document',
];

// --- Колонки, которые точно являются числами ---
const NUMERIC_COLUMNS = [
  'Amount due',
  'Debt remaining balance',
];

/**
 * Получить метаданные для колонки
 */
function getColumnMetadata(columnName) {
  if (KNOWN_COLUMNS[columnName]) {
    return {
      ...KNOWN_COLUMNS[columnName],
      originalName: columnName,
    };
  }

  // Автоопределение по имени
  const lowerName = columnName.toLowerCase();
  if (lowerName.includes('date') || lowerName.includes('дата')) {
    return {
      displayName: columnName,
      dbType: 'DATE',
      displayType: 'date',
      filterType: 'date-tree',
      originalName: columnName,
    };
  }

  if (lowerName.includes('amount') || lowerName.includes('sum') ||
      lowerName.includes('сумма') || lowerName.includes('balance') ||
      lowerName.includes('долг') || lowerName.includes('остаток')) {
    return {
      displayName: columnName,
      dbType: 'DOUBLE',
      displayType: 'number',
      filterType: 'numeric',
      originalName: columnName,
    };
  }

  // По умолчанию — текст
  return {
    displayName: columnName,
    dbType: 'VARCHAR',
    displayType: 'text',
    filterType: 'text',
    originalName: columnName,
  };
}

/**
 * Получить метаданные для всех колонок
 */
function getAllColumnMetadata(columnNames) {
  const metadata = {};
  columnNames.forEach(name => {
    metadata[name] = getColumnMetadata(name);
  });
  return metadata;
}

/**
 * Получить отображаемое имя колонки
 */
function getDisplayName(columnName) {
  const meta = getColumnMetadata(columnName);
  return meta.displayName;
}

/**
 * Получить полный заголовок: "Русское имя (английское)"
 */
function getFullDisplayName(columnName) {
  const meta = getColumnMetadata(columnName);
  if (meta.displayName !== columnName) {
    return `${meta.displayName} (${columnName})`;
  }
  return columnName;
}

/**
 * Определить тип фильтра для колонки
 */
function getFilterType(columnName) {
  const meta = getColumnMetadata(columnName);
  return meta.filterType;
}

/**
 * Определить тип отображения для колонки
 */
function getDisplayType(columnName) {
  const meta = getColumnMetadata(columnName);
  return meta.displayType;
}

/**
 * Является ли колонка датой
 */
function isDateColumn(columnName) {
  return DATE_COLUMNS.includes(columnName) ||
    getColumnMetadata(columnName).displayType === 'date';
}

/**
 * Является ли колонка числовой
 */
function isNumericColumn(columnName) {
  return NUMERIC_COLUMNS.includes(columnName) ||
    getColumnMetadata(columnName).displayType === 'number';
}

/**
 * Форматировать значение для отображения
 */
function formatValueForDisplay(value, columnName) {
  const meta = getColumnMetadata(columnName);
  return formatting.formatValue(value, meta);
}

/**
 * Получить все известные колонки
 */
function getKnownColumns() {
  return Object.keys(KNOWN_COLUMNS);
}

/**
 * Проверить, известна ли колонка
 */
function isKnownColumn(columnName) {
  return columnName in KNOWN_COLUMNS;
}

// ============================================================
// ЭКСПОРТ (глобальная переменная для browser context)
// ============================================================

window.columnMetadata = {
  KNOWN_COLUMNS,
  DATE_COLUMNS,
  NUMERIC_COLUMNS,
  getColumnMetadata,
  getAllColumnMetadata,
  getDisplayName,
  getFullDisplayName,
  getFilterType,
  getDisplayType,
  isDateColumn,
  isNumericColumn,
  formatValueForDisplay,
  getKnownColumns,
  isKnownColumn,
};
