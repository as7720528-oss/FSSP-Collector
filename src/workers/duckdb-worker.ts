import { parentPort } from 'worker_threads';
import * as duckdb from 'duckdb';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as XLSX from 'xlsx';

// ============================================================
// SSP Collector — DuckDB Worker (расширен для компаний и обогащения)
// - Дисковый DuckDB
// - импорт XLSX
// - база companies_db
// - обогащение CSV
// - сохранение настроек
// ============================================================

let db: duckdb.Database | null = null;
let isDiskBacked = false;
let settingsPath = '';
let settingsCache: any = null;

function getAppDataPath() {
  const base = process.env.APPDATA || (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : path.join(os.homedir(), '.config'));
  const dir = path.join(base, 'ssp-collector');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getDatabasePath() {
  const dir = getAppDataPath();
  if (!settingsPath) {
    settingsPath = path.join(dir, 'settings.json');
  }
  return path.join(dir, 'ssp_collector.duckdb');
}

function getDatabase(): duckdb.Database {
  if (!db) {
    try {
      const databasePath = getDatabasePath();
      log('INFO', `DuckDB: Attempting to open database at ${databasePath}`);
      db = new duckdb.Database(databasePath);
      isDiskBacked = true;
      log('INFO', `DuckDB: disk-backed database created successfully`);
    } catch (e) {
      log('WARN', `DuckDB: disk-backed failed, switching to in-memory mode: ${e}`);
      db = new duckdb.Database(':memory:');
      isDiskBacked = false;
    }
  }
  return db;
}

function getCompaniesDbColumns(callback: (columns: string[]) => void) {
  const database = getDatabase();
  database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'companies_db'", (err: any, rows: any) => {
    if (err || !rows) {
      callback([]);
      return;
    }
    callback(rows.map((row: any) => row.column_name));
  });
}

// --- Кеширование уникальных значений ---
interface CacheEntry {
  values: { value: string; count: number }[];
  timestamp: number;
}
const uniqueValuesCache: Record<string, CacheEntry> = {};
const CACHE_TTL = 5 * 60 * 1000; // 5 минут

// --- Кеш типов колонок ---
const columnTypesCache: Record<string, string> = {};

// --- Логирование ---
const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 } as const;
type LogLevel = keyof typeof LOG_LEVELS;
const LOG_SOURCE = 'DuckDB Worker';
const logs: { timestamp: string; level: LogLevel; source: string; message: string }[] = [];
const MAX_LOGS = 1000;

function log(level: LogLevel, message: string) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    source: LOG_SOURCE,
    message,
  };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();

  const levelStr = `[${level}]`;
  console.log(`${levelStr} ${message}`);
}

// --- Колонки с датами (для специальной обработки) ---
const DATE_COLUMNS = [
  'Date of the institution of proceeding',
  'Date of the executive document',
];

// ============================================================
// ИНИЦИАЛИЗАЦИЯ БД
// ============================================================

// ============================================================
// ИМПОРТ CSV
// ============================================================

function handleImport(filePath: string) {
  const database = getDatabase();

  // Очистка кеша при новом импорте
  Object.keys(uniqueValuesCache).forEach(k => delete uniqueValuesCache[k]);

  // Escape single quotes in file path for SQL
  const escapedPath = filePath.replace(/'/g, "''");

  log('INFO', `Starting CSV import from: ${filePath}`);
  parentPort?.postMessage({ type: 'import-progress', progress: 'Чтение CSV...' });

  // Попытка 1: автоопределение типов
  database.all(
    `CREATE OR REPLACE TABLE enforcement_data AS SELECT * FROM read_csv_auto('${escapedPath}')`,
    (err: any) => {
      if (err) {
        log('WARN', `Import error (trying with all_varchar=true): ${err.message}`);
        parentPort?.postMessage({ type: 'import-progress', progress: 'Импорт в текстовом режиме...' });

        // Попытка 2: все колонки как VARCHAR
        database.all(
          `CREATE OR REPLACE TABLE enforcement_data AS SELECT * FROM read_csv_auto('${escapedPath}', all_varchar=true)`,
          (err2: any) => {
            if (err2) {
              log('ERROR', `Import failed: ${err2.message}`);
              parentPort?.postMessage({ type: 'import-error', error: err2.message });
              return;
            }
            log('INFO', 'Import completed with all_varchar=true');
            finishImport(database);
          }
        );
        return;
      }

      // Успешный импорт — проверяем и конвертируем колонки дат
      log('INFO', 'Import completed with auto-detection');
      finishImport(database);
    }
  );
}

/**
 * Преобразует колонки дат из строкового формата в DATE
 * Поддерживаемые форматы: ДД.ММ.ГГГГ, ДД-ММ-ГГГГ
 * Если не удалось конвертировать — оставляем как VARCHAR,
 * но добавляем виртуальные колонки для сортировки/фильтрации
 */
function fixDateColumns(database: duckdb.Database, callback: () => void) {
  // Находим колонки, похожие на даты
  database.all(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'enforcement_data'",
    (err: any, columns: any) => {
      if (err) {
        log('ERROR', `Error getting columns: ${err.message}`);
        callback();
        return;
      }

      const dateColumns: string[] = [];
      columns.forEach((c: any) => {
        const lowerName = c.column_name.toLowerCase();
        if ((lowerName.includes('date') || lowerName.includes('даты') || lowerName.includes('возбуждения') || lowerName.includes('исп. документа'))
            && (c.data_type === 'VARCHAR' || c.data_type === 'STRING')) {
          dateColumns.push(c.column_name);
        }
      });

      if (dateColumns.length === 0) {
        log('INFO', 'No date columns to convert');
        callback();
        return;
      }

      log('INFO', `Attempting to convert ${dateColumns.length} date columns...`);

      // Для каждой колонки пробуем конвертировать из разных форматов
      let completed = 0;

      dateColumns.forEach((colName) => {
        // Форматы для попытки конвертации (в порядке приоритета)
        const formats = [
          '%d.%m.%Y',      // 27.03.2026
          '%Y-%m-%d',      // 2026-03-27
          '%d-%m-%Y',      // 27-03-2026
        ];

        tryConvertColumn(colName, formats, 0, () => {
          completed++;
          if (completed === dateColumns.length) {
            callback();
          }
        });
      });
    }
  );
}

/**
 * Рекурсивно пробуем разные форматы для конвертации колонки
 */
function tryConvertColumn(colName: string, formats: string[], idx: number, callback: () => void) {
  const database = getDatabase();

  if (idx >= formats.length) {
    // Все форматы попробовали — оставляем как VARCHAR
    log('WARN', `Date column "${colName}" could not be converted from any format. Keeping as VARCHAR.`);
    callback();
    return;
  }

  const fmt = formats[idx];
  const sql = `ALTER TABLE enforcement_data ALTER COLUMN "${colName}" TYPE DATE USING strptime("${colName}", '${fmt}')`;

  database.all(sql, (err: any) => {
    if (err) {
      // Этот формат не подошёл — пробуем следующий
      log('DEBUG', `Date column "${colName}" format ${fmt} failed: ${err.message}`);
      tryConvertColumn(colName, formats, idx + 1, callback);
    } else {
      log('INFO', `Date column "${colName}" converted to DATE with format ${fmt}`);
      callback();
    }
  });
}

function finishImport(database: duckdb.Database) {
  parentPort?.postMessage({ type: 'import-progress', progress: 'Подсчёт строк...' });

  database.all('SELECT COUNT(*) as total FROM enforcement_data', (err: any, rows: any) => {
    if (err) {
      log('ERROR', `Count error: ${err.message}`);
      parentPort?.postMessage({ type: 'import-error', error: err.message });
      return;
    }

    const total = Number(rows?.[0]?.total || 0);
    log('INFO', `Import completed. Total rows: ${total}`);

    // Получаем колонки
    database.all(
      "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'enforcement_data'",
      (err: any, columns: any) => {
        if (err) {
          log('ERROR', `Columns error: ${err.message}`);
          parentPort?.postMessage({ type: 'import-error', error: err.message });
          return;
        }

        const columnNames = columns?.map((c: any) => c.column_name) || [];

        // Сохраняем типы колонок в кеш
        columns?.forEach((c: any) => {
          columnTypesCache[c.column_name] = c.data_type;
        });

        parentPort?.postMessage({ type: 'import-progress', progress: 'Преобразование дат...' });

        // Преобразуем строковые даты в DATE
        fixDateColumns(database, () => {
          parentPort?.postMessage({ type: 'import-progress', progress: 'Создание индексов...' });

          // Создаём индексы
          createIndexes(database, () => {
            log('INFO', 'Indexes created');
            parentPort?.postMessage({
              type: 'import-success',
              totalRows: total,
              columns: columnNames,
              isDiskBacked,
            });
          });
        });
      }
    );
  });
}

function createIndexes(database: duckdb.Database, callback: () => void) {
  const indexes = [
    "CREATE INDEX IF NOT EXISTS idx_inn ON enforcement_data(\"Debtor TIN\")",
    "CREATE INDEX IF NOT EXISTS idx_department ON enforcement_data(\"Departments of bailiffs\")",
    "CREATE INDEX IF NOT EXISTS idx_debtor ON enforcement_data(\"The name of the debtor\")",
    "CREATE INDEX IF NOT EXISTS idx_date_proceeding ON enforcement_data(\"Date of the institution of proceeding\")",
    "CREATE INDEX IF NOT EXISTS idx_date_document ON enforcement_data(\"Date of the executive document\")",
  ];

  let completed = 0;

  indexes.forEach((sql) => {
    database.all(sql, (err: any) => {
      if (err) {
        log('DEBUG', `Index creation skipped: ${err.message}`);
      }
      completed++;
      if (completed === indexes.length) {
        callback();
      }
    });
  });
}

function quoteIdentifier(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function normalizeInnValue(value: any): string {
  if (value === null || value === undefined) return '';
  // Удаляем всё кроме цифр и убираем ведущие нули для надежного сравнения
  return String(value).replace(/\D/g, '').replace(/^0+/, '');
}

function normalizeInnSql(expr: string): string {
  const digits = `regexp_replace(coalesce(${expr}, ''), '[^0-9]', '')`;
  // Убираем ведущие нули в SQL аналогично normalizeInnValue
  return `ltrim(${digits}, '0')`;
}

function migrateCompaniesTable(
  database: duckdb.Database,
  existingColumns: string[],
  normalizedColumns: string[],
  callback: () => void
) {
  const effectiveExisting = existingColumns.filter((name) => name !== 'row_id');
  const targetColumns = Array.from(new Set([...effectiveExisting, ...normalizedColumns]));
  const tempTable = 'companies_db_migration';

  const createColumns = targetColumns
    .map((col) => `${quoteIdentifier(col)} VARCHAR`)
    .join(', ');

  const insertColumns = effectiveExisting.map(quoteIdentifier).join(', ');
  const selectColumns = effectiveExisting.map(quoteIdentifier).join(', ');

  const createSql = `CREATE TABLE ${tempTable} (${createColumns})`;

  database.all(`DROP TABLE IF EXISTS ${tempTable}`, (dropTmpErr: any) => {
    if (dropTmpErr) {
      log('WARN', `Failed to drop temp migration table: ${dropTmpErr.message}`);
    }

    database.all(createSql, (createErr: any) => {
      if (createErr) {
        log('ERROR', `Failed to create temp companies table: ${createErr.message}`);
        parentPort?.postMessage({ type: 'companies-import-error', error: createErr.message });
        return;
      }

      const copyRows = () => {
        if (effectiveExisting.length === 0) {
          return finishRename();
        }

        const insertSql = `INSERT INTO ${tempTable} (${insertColumns}) SELECT ${selectColumns} FROM companies_db`;
        database.all(insertSql, (insertErr: any) => {
          if (insertErr) {
            log('ERROR', `Failed to migrate rows from old companies_db: ${insertErr.message}`);
            parentPort?.postMessage({ type: 'companies-import-error', error: insertErr.message });
            return;
          }
          finishRename();
        });
      };

      const finishRename = () => {
        database.all('DROP TABLE companies_db', (dropErr: any) => {
          if (dropErr) {
            log('ERROR', `Failed to drop legacy companies_db during migration: ${dropErr.message}`);
            parentPort?.postMessage({ type: 'companies-import-error', error: dropErr.message });
            return;
          }
          database.all(`ALTER TABLE ${tempTable} RENAME TO companies_db`, (renameErr: any) => {
            if (renameErr) {
              log('ERROR', `Failed to rename migrated companies table: ${renameErr.message}`);
              parentPort?.postMessage({ type: 'companies-import-error', error: renameErr.message });
              return;
            }
            log('INFO', 'Successfully migrated companies_db without row_id');
            callback();
          });
        });
      };

      copyRows();
    });
  });
}

function loadSettings() {
  try {
    if (settingsPath && fs.existsSync(settingsPath)) {
      const raw = fs.readFileSync(settingsPath, 'utf-8');
      settingsCache = JSON.parse(raw);
    } else {
      settingsCache = {};
    }
  } catch (error: any) {
    log('WARN', `Failed to load settings: ${error.message}`);
    settingsCache = {};
  }
  parentPort?.postMessage({ type: 'settings-loaded', settings: settingsCache });
}

function saveSettings(settings: any) {
  try {
    if (!settingsPath) getDatabasePath();
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
    settingsCache = settings;
    parentPort?.postMessage({ type: 'settings-saved' });
  } catch (error: any) {
    log('ERROR', `Failed to save settings: ${error.message}`);
    parentPort?.postMessage({ type: 'settings-saved', error: error.message });
  }
}

function ensureCompaniesTable(database: duckdb.Database, columns: string[], callback: () => void) {
  const normalizedColumns = [...columns, 'normalized_inn'];
  log('INFO', `Creating companies_db table if not exists`);
  log('DEBUG', `Columns to create: ${JSON.stringify(normalizedColumns)}`);
  
  database.all("CREATE TABLE IF NOT EXISTS companies_db (normalized_inn VARCHAR)", (err: any) => {
    if (err) {
      log('ERROR', `Create companies_db failed: ${err.message}`);
      parentPort?.postMessage({ type: 'companies-import-error', error: err.message });
      return;
    }

    log('DEBUG', `Table companies_db created/exists`);
    database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'companies_db'", (err2: any, rows: any) => {
      if (err2) {
        log('ERROR', `Read companies_db columns failed: ${err2.message}`);
        parentPort?.postMessage({ type: 'companies-import-error', error: err2.message });
        return;
      }

      const existing = (rows || []).map((row: any) => row.column_name);
      log('DEBUG', `Existing columns in companies_db: ${JSON.stringify(existing)}`);
      
      const hasRowId = existing.includes('row_id');
      const effectiveExisting = existing.filter((name: string) => name !== 'row_id');
      const targetColumns = Array.from(new Set([...effectiveExisting, ...normalizedColumns]));
      const missing = targetColumns.filter((col) => !effectiveExisting.includes(col));
      log('DEBUG', `Target companies_db columns: ${JSON.stringify(targetColumns)}`);
      log('DEBUG', `Missing columns to add: ${JSON.stringify(missing)}`);
      
      function continueWithColumns() {
        let completed = 0;
        if (missing.length === 0) {
          log('INFO', `All columns exist in companies_db`);
          createCompaniesIndexes(database, callback);
          return;
        }
        missing.forEach((col) => {
          log('DEBUG', `Adding column: ${col}`);
          database.all(`ALTER TABLE companies_db ADD COLUMN ${quoteIdentifier(col)} VARCHAR`, (err3: any) => {
            if (err3) {
              log('WARN', `Add column ${col} skipped: ${err3.message}`);
            } else {
              log('DEBUG', `Added column: ${col}`);
            }
            completed++;
            if (completed === missing.length) {
              log('INFO', `All columns added to companies_db`);
              createCompaniesIndexes(database, callback);
            }
          });
        });
      }
      
      if (hasRowId) {
        log('INFO', 'Dropping legacy row_id column from companies_db');
        database.all('ALTER TABLE companies_db DROP COLUMN row_id', (dropErr: any) => {
          if (dropErr) {
            log('WARN', `Drop row_id skipped: ${dropErr.message}`);
            log('INFO', 'Attempting migration to remove row_id from companies_db');
            migrateCompaniesTable(database, existing, normalizedColumns, continueWithColumns);
            return;
          }
          log('DEBUG', 'Dropped legacy row_id column from companies_db');
          continueWithColumns();
        });
      } else {
        continueWithColumns();
      }
    });
  });
}

function createCompaniesIndexes(database: duckdb.Database, callback: () => void) {
  database.all("CREATE INDEX IF NOT EXISTS idx_companies_normalized_inn ON companies_db(normalized_inn)", (err: any) => {
    if (err) {
      log('DEBUG', `Companies index creation skipped: ${err.message}`);
    }
    callback();
  });
}

function parseXlsxToRows(filePath: string) {
  const workbook = XLSX.readFile(filePath, { cellDates: true, cellText: false, raw: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('Нет листа в XLSX');
  }
  const sheet = workbook.Sheets[sheetName];
  const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
  const headers: string[] = [];

  for (let col = range.s.c; col <= range.e.c; col += 1) {
    const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r, c: col })];
    const value = cell ? String(cell.v ?? cell.w ?? '').trim() : '';
    headers.push(value || `Column${col + 1}`);
  }

  const rows: any[] = [];
  for (let row = range.s.r + 1; row <= range.e.r; row += 1) {
    const data: any = {};
    let rowHasData = false;
    for (let col = range.s.c; col <= range.e.c; col += 1) {
      const header = headers[col - range.s.c];
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: col })];
      let value: any = '';
      
      if (cell) {
        // Используем raw value если доступно, иначе преобразованное
        value = cell.v ?? cell.w ?? '';
        
        // Конвертируем в строку для консистентности
        if (value !== '' && value !== null && value !== undefined) {
          value = String(value).trim();
        } else {
          value = '';
        }
      }
      
      if (value !== '' && value !== null && value !== undefined) {
        rowHasData = true;
      }
      data[header] = value;
      
      // Сохраняем ссылки если они есть (для гиперссылок)
      if (cell && cell.l && cell.l.Target) {
        data[`__link_${header}`] = cell.l.Target;
      }
    }
    if (rowHasData) {
      rows.push(data);
    }
  }

  return { rows, headers };
}

function upsertCompaniesRows(database: duckdb.Database, rows: any[], columns: string[], callback: (error?: any) => void) {
  const insertColumns = [...columns, 'normalized_inn'];
  const placeholders = insertColumns.map(() => '?').join(', ');
  const insertSql = `INSERT INTO companies_db (${insertColumns.map(quoteIdentifier).join(', ')}) VALUES (${placeholders})`;

  log('DEBUG', `upsertCompaniesRows: ${rows.length} rows, ${insertColumns.length} columns`);

  let finished = false;

  function finishWithError(error: any) {
    if (finished) return;
    finished = true;
    const message = error?.message || String(error);
    log('ERROR', `Companies import failed: ${message}`);
    database.all('ROLLBACK', (rollbackError: any) => {
      if (rollbackError) {
        log('ERROR', `Rollback failed: ${rollbackError.message}`);
      } else {
        log('INFO', 'Transaction rolled back');
      }
      parentPort?.postMessage({ type: 'companies-import-error', error: message });
      callback(error);
    });
  }

  function insertRow(index: number) {
    if (finished) return;

    if (index >= rows.length) {
      database.all('COMMIT', (commitError: any) => {
        if (commitError) {
          finishWithError(commitError);
          return;
        }
        log('INFO', `Transaction committed, ${rows.length} rows inserted`);
        callback();
      });
      return;
    }

    const row = rows[index];
    const innColumn = columns.find((col) => /inn|инн/i.test(col));
    const innValue = innColumn ? row[innColumn] : '';
    const normalized = normalizeInnValue(innValue);
    row.normalized_inn = normalized;

    const values = insertColumns.map((col) => {
      const val = row[col];
      return val === '' || val === null || val === undefined ? null : val;
    });

    function executeInsert() {
      database.all(insertSql, ...values, (insertError: any) => {
        if (insertError) {
          finishWithError(insertError);
          return;
        }
        insertRow(index + 1);
      });
    }

    if (normalized) {
      database.all('DELETE FROM companies_db WHERE normalized_inn = ?', [normalized], (deleteError: any) => {
        if (deleteError) {
          finishWithError(deleteError);
          return;
        }
        executeInsert();
      });
    } else {
      executeInsert();
    }
  }

  database.all('BEGIN TRANSACTION', (beginError: any) => {
    if (beginError) {
      finishWithError(beginError);
      return;
    }
    log('DEBUG', `Starting to insert ${rows.length} company rows`);
    insertRow(0);
  });
}

function importCompaniesXlsx(filePath: string, mode: string) {
  const database = getDatabase();
  let parsed;
  try {
    log('INFO', `Parsing XLSX file: ${filePath}`);
    parsed = parseXlsxToRows(filePath);
    log('INFO', `Successfully parsed XLSX: ${parsed.rows.length} rows, ${parsed.headers.length} columns`);
    log('DEBUG', `Headers: ${JSON.stringify(parsed.headers)}`);
  } catch (error: any) {
    const errorMessage = error?.message || String(error);
    log('ERROR', `Failed to parse XLSX: ${errorMessage}`);
    if (error?.stack) {
      log('ERROR', `XLSX parse stack: ${error.stack}`);
    }
    parentPort?.postMessage({ type: 'companies-import-error', error: errorMessage, stack: error?.stack });
    return;
  }

  const rows = parsed.rows;
  const headers = parsed.headers;

  function insertRows() {
    upsertCompaniesRows(database, rows, headers, (error?: any) => {
      if (error) {
        return;
      }
      createCompaniesIndexes(database, () => {
        log('INFO', `Companies import completed: ${rows.length} rows, ${headers.length} columns`);
        parentPort?.postMessage({ type: 'companies-import-success', totalRows: rows.length, columns: headers, isDiskBacked });
      });
    });
  }

  if (mode === 'replace') {
    log('INFO', 'Dropping existing companies_db table (replace mode)');
    database.all('DROP TABLE IF EXISTS companies_db', (dropError: any) => {
      if (dropError) {
        log('ERROR', `Drop companies_db failed: ${dropError.message}`);
        parentPort?.postMessage({ type: 'companies-import-error', error: dropError.message });
        return;
      }
      log('INFO', 'Creating new companies_db table');
      ensureCompaniesTable(database, headers, insertRows);
    });
  } else {
    log('INFO', 'Appending to existing companies_db table (append mode)');
    ensureCompaniesTable(database, headers, insertRows);
  }
}

function queryCompaniesDb(params: any) {
  const database = getDatabase();
  const filters = params.filters || {};
  const sortColumn = params.sortColumn;
  const sortDirection = params.sortDirection || 'ASC';
  const limit = Number(params.limit) || 1000;
  const offset = Number(params.offset) || 0;

  const { whereClause, params: whereParams } = buildWhereClause(filters);
  const orderByClause = sortColumn ? ` ORDER BY ${quoteIdentifier(sortColumn)} ${sortDirection}` : '';
  const query = `SELECT * FROM companies_db${whereClause}${orderByClause} LIMIT ${limit} OFFSET ${offset}`;

  database.all(query, ...whereParams, (err: any, rows: any) => {
    if (err) {
      parentPort?.postMessage({ type: 'query-companies-error', error: err.message });
      return;
    }
    database.all(`SELECT COUNT(*) as total FROM companies_db${whereClause}`, ...whereParams, (countErr: any, countRows: any) => {
      if (countErr) {
        parentPort?.postMessage({ type: 'query-companies-error', error: countErr.message });
        return;
      }
      const total = Number(countRows?.[0]?.total || 0);
      parentPort?.postMessage({ type: 'query-companies-success', data: rows || [], total, columns: rows?.[0] ? Object.keys(rows[0]) : [] });
    });
  });
}

function exportCompaniesDb(params: any) {
  const database = getDatabase();
  const filters = params.filters || {};
  const { whereClause, params: whereParams } = buildWhereClause(filters);
  const query = `SELECT * FROM companies_db${whereClause}`;
  database.all(query, ...whereParams, (err: any, rows: any) => {
    if (err) {
      parentPort?.postMessage({ type: 'export-companies-error', error: err.message });
      return;
    }
    parentPort?.postMessage({ type: 'export-companies-success', data: rows || [], columns: rows?.[0] ? Object.keys(rows[0]) : [] });
  });
}

function queryEnrichedResults(params: any) {
  params.tableName = 'enriched_results';
  handleQuery(params);
}

function getEnrichedColumns(callback: (columns: string[], exists: boolean) => void) {
  const database = getDatabase();
  database.all("SELECT table_name FROM information_schema.tables WHERE table_name = 'enriched_results'", (err: any, rows: any) => {
    if (err || !rows || rows.length === 0) {
      callback([], false);
      return;
    }
    database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'enriched_results'", (err2: any, cols: any) => {
      if (err2 || !cols) {
        callback([], false);
        return;
      }
      callback(cols.map((row: any) => row.column_name), true);
    });
  });
}

function exportEnrichedData(params: any) {
  const database = getDatabase();
  const search = String(params.search || '').trim();

  getEnrichedColumns((columns, exists) => {
    if (!exists) {
      parentPort?.postMessage({ type: 'export-success', data: [], columns: [] });
      return;
    }

    const searchClause = search && columns.length
      ? ` WHERE ${columns.map((col) => `${quoteIdentifier(col)} ILIKE ?`).join(' OR ')}`
      : '';
    const searchParams = search && columns.length ? Array(columns.length).fill(`%${search}%`) : [];
    const query = `SELECT * FROM enriched_results${searchClause}`;

    database.all(query, ...searchParams, (err: any, rows: any) => {
      if (err) {
        parentPort?.postMessage({ type: 'export-error', error: err.message });
        return;
      }
      parentPort?.postMessage({ type: 'export-success', data: rows || [], columns: rows?.[0] ? Object.keys(rows[0]) : [] });
    });
  });
}

function enrichCurrentCsv(params: any) {
  getCompaniesDbColumns((dbColumns) => {
    const database = getDatabase();
    const { debtorInnColumn, creditorInnColumn, companyInnColumn, selectedCompanyColumns } = params;

    const selectedColumns = Array.isArray(selectedCompanyColumns) ? selectedCompanyColumns : [];
    if (!debtorInnColumn || !creditorInnColumn || !companyInnColumn || selectedColumns.length === 0) {
      parentPort?.postMessage({ type: 'enrich-error', error: 'Не заданы ключи или столбцы для обогащения' });
      return;
    }

    const debtorExpr = normalizeInnSql(`e.${quoteIdentifier(debtorInnColumn)}`);
    const creditorExpr = normalizeInnSql(`e.${quoteIdentifier(creditorInnColumn)}`);
    const companyExpr = normalizeInnSql(`c_d.${quoteIdentifier(companyInnColumn)}`);
    const companyExpr2 = normalizeInnSql(`c_c.${quoteIdentifier(companyInnColumn)}`);

    const debtorFields: string[] = [];
    selectedColumns.forEach((col: string) => {
      debtorFields.push(`c_d.${quoteIdentifier(col)} AS ${quoteIdentifier(`debtor_${col}`)}`);
      const linkCol = `__link_${col}`;
      if (dbColumns.includes(linkCol)) {
        debtorFields.push(`c_d.${quoteIdentifier(linkCol)} AS ${quoteIdentifier(`debtor___link_${col}`)}`);
      }
    });

    const creditorFields: string[] = [];
    selectedColumns.forEach((col: string) => {
      creditorFields.push(`c_c.${quoteIdentifier(col)} AS ${quoteIdentifier(`creditor_${col}`)}`);
      const linkCol = `__link_${col}`;
      if (dbColumns.includes(linkCol)) {
        creditorFields.push(`c_c.${quoteIdentifier(linkCol)} AS ${quoteIdentifier(`creditor___link_${col}`)}`);
      }
    });

    const sql = `CREATE OR REPLACE TABLE enriched_results AS
SELECT
  e.*,
  ${debtorFields.join(', ')},
  ${creditorFields.join(', ')},
  CASE WHEN ${companyExpr} IS NOT NULL THEN TRUE ELSE FALSE END AS ${quoteIdentifier('match_by_debtor_inn')},
  CASE WHEN ${companyExpr} IS NULL AND ${companyExpr2} IS NOT NULL THEN TRUE ELSE FALSE END AS ${quoteIdentifier('match_by_creditor_inn')},
  COALESCE(${companyExpr}, ${companyExpr2}) AS ${quoteIdentifier('company_match_key')}
FROM enforcement_data e
LEFT JOIN companies_db c_d ON ${debtorExpr} = ${companyExpr}
LEFT JOIN companies_db c_c ON ${creditorExpr} = ${companyExpr2}`;

    log('DEBUG', `Enrichment SQL: ${sql}`);
    database.all(sql, (err: any) => {
      if (err) {
        log('ERROR', `Enrichment SQL failed: ${err.message}`);
        parentPort?.postMessage({ type: 'enrich-error', error: err.message });
        return;
      }
      database.all('SELECT COUNT(*) as total FROM enriched_results', (countErr: any, countRows: any) => {
        if (countErr) {
          parentPort?.postMessage({ type: 'enrich-error', error: countErr.message });
          return;
        }
        const total = Number(countRows?.[0]?.total || 0);
        log('INFO', `Enrichment completed. Total enriched rows: ${total}`);
        parentPort?.postMessage({ type: 'enrich-success', totalRows: total });
      });
    });
  });
}

// ============================================================
// НОВАЯ СИСТЕМА ФИЛЬТРАЦИИ
// ============================================================

/**
 * Построить WHERE clause из FilterState
 * Каждый фильтр → одно условие
 * Несколько фильтров → объединяются через AND
 */
function buildWhereClause(filters: Record<string, any>): { whereClause: string; params: any[] } {
  const conditions: string[] = [];
  const params: any[] = [];

  if (!filters) return { whereClause: '', params: [] };

  Object.entries(filters).forEach(([columnName, filter]) => {
    const result = buildColumnCondition(columnName, filter);
    if (result.sql) {
      conditions.push(result.sql);
      params.push(...result.params);
    }
  });

  const whereClause = conditions.length > 0
    ? ` WHERE ${conditions.join(' AND ')}`
    : '';

  return { whereClause, params };
}

/**
 * Построить условие для одной колонки
 */
function buildColumnCondition(columnName: string, filter: any): { sql: string; params: any[] } {
  if (!filter || !filter.type) {
    // Старый формат: простое текстовое значение
    return buildTextCondition(columnName, 'contains', [String(filter)]);
  }

  switch (filter.type) {
    case 'text':
      return buildTextCondition(columnName, filter.mode, filter.values, filter.includeBlank);
    case 'numeric':
      return buildNumericCondition(columnName, filter.mode, filter, filter.includeBlank);
    case 'date':
      return buildDateCondition(columnName, filter.mode, filter, filter.includeBlank);
    case 'date-tree':
      // Передаём тип колонки из кеша
      const colType = columnTypesCache[columnName] || 'VARCHAR';
      return buildDateTreeCondition(columnName, filter.selectedNodes, filter.includeBlank, colType);
    default:
      return { sql: '', params: [] };
  }
}

/**
 * Текстовый фильтр
 */
function buildTextCondition(
  columnName: string,
  mode: string,
  values: string[],
  includeBlank?: boolean
): { sql: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];

  switch (mode) {
    case 'contains':
      if (values[0]) {
        parts.push(`"${columnName}" ILIKE ?`);
        params.push(`%${values[0]}%`);
      }
      break;

    case 'notContains':
      if (values[0]) {
        parts.push(`("${columnName}" NOT ILIKE ? OR "${columnName}" IS NULL)`);
        params.push(`%${values[0]}%`);
      }
      break;

    case 'equals':
      if (values[0]) {
        parts.push(`"${columnName}" = ?`);
        params.push(values[0]);
      }
      break;

    case 'notEquals':
      if (values[0]) {
        parts.push(`("${columnName}" != ? OR "${columnName}" IS NULL)`);
        params.push(values[0]);
      }
      break;

    case 'startsWith':
      if (values[0]) {
        parts.push(`"${columnName}" ILIKE ?`);
        params.push(`${values[0]}%`);
      }
      break;

    case 'endsWith':
      if (values[0]) {
        parts.push(`"${columnName}" ILIKE ?`);
        params.push(`%${values[0]}`);
      }
      break;

    case 'in':
      if (values.length > 0) {
        const placeholders = values.map(() => '?').join(', ');
        parts.push(`"${columnName}" IN (${placeholders})`);
        params.push(...values);
      }
      break;

    case 'blank':
      parts.push(`("${columnName}" IS NULL OR "${columnName}" = '')`);
      break;

    case 'notBlank':
      parts.push(`"${columnName}" IS NOT NULL AND "${columnName}" != ''`);
      break;
  }

  // Добавляем includeBlank
  if (includeBlank && mode !== 'blank' && mode !== 'notBlank') {
    parts.push(`"${columnName}" IS NULL OR "${columnName}" = ''`);
  }

  if (parts.length === 0) return { sql: '', params: [] };

  const sql = parts.length > 1
    ? `(${parts.join(' OR ')})`
    : parts[0];

  return { sql, params };
}

/**
 * Числовой фильтр
 */
function buildNumericCondition(
  columnName: string,
  mode: string,
  filter: any,
  includeBlank?: boolean
): { sql: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];

  switch (mode) {
    case 'equals':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`"${columnName}" = ?`);
        params.push(filter.value);
      }
      break;

    case 'notEquals':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`("${columnName}" != ? OR "${columnName}" IS NULL)`);
        params.push(filter.value);
      }
      break;

    case 'between':
      if (filter.min !== null && filter.min !== undefined && filter.max !== null && filter.max !== undefined) {
        parts.push(`("${columnName}" >= ? AND "${columnName}" <= ?)`);
        params.push(filter.min, filter.max);
      }
      break;

    case 'greaterThan':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`"${columnName}" > ?`);
        params.push(filter.value);
      }
      break;

    case 'lessThan':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`"${columnName}" < ?`);
        params.push(filter.value);
      }
      break;

    case 'greaterThanOrEqual':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`"${columnName}" >= ?`);
        params.push(filter.value);
      }
      break;

    case 'lessThanOrEqual':
      if (filter.value !== null && filter.value !== undefined) {
        parts.push(`"${columnName}" <= ?`);
        params.push(filter.value);
      }
      break;

    case 'blank':
      parts.push(`("${columnName}" IS NULL OR "${columnName}" = '')`);
      break;
  }

  if (includeBlank && mode !== 'blank') {
    parts.push(`"${columnName}" IS NULL`);
  }

  if (parts.length === 0) return { sql: '', params: [] };

  const sql = parts.length > 1
    ? `(${parts.join(' OR ')})`
    : parts[0];

  return { sql, params };
}

/**
 * Фильтр дат
 */
function buildDateCondition(
  columnName: string,
  mode: string,
  filter: any,
  includeBlank?: boolean
): { sql: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];

  switch (mode) {
    case 'specific':
      if (filter.dates && filter.dates.length > 0) {
        const placeholders = filter.dates.map(() => '?').join(', ');
        parts.push(`DATE("${columnName}") IN (${placeholders})`);
        params.push(...filter.dates);
      }
      break;

    case 'between':
      if (filter.startDate && filter.endDate) {
        parts.push(`DATE("${columnName}") >= ? AND DATE("${columnName}") <= ?`);
        params.push(filter.startDate, filter.endDate);
      }
      break;

    case 'before':
      if (filter.dates && filter.dates[0]) {
        parts.push(`DATE("${columnName}") < ?`);
        params.push(filter.dates[0]);
      }
      break;

    case 'after':
      if (filter.dates && filter.dates[0]) {
        parts.push(`DATE("${columnName}") > ?`);
        params.push(filter.dates[0]);
      }
      break;

    case 'blank':
      parts.push(`("${columnName}" IS NULL)`);
      break;
  }

  if (includeBlank && mode !== 'blank') {
    parts.push(`"${columnName}" IS NULL`);
  }

  if (parts.length === 0) return { sql: '', params: [] };

  const sql = parts.length > 1
    ? `(${parts.join(' OR ')})`
    : parts[0];

  return { sql, params };
}

/**
 * Фильтр дерева дат
 * selectedNodes: ["2024", "2024-03", "2001-01-18"]
 * Поддерживает колонки типа DATE и VARCHAR (с форматом ДД.ММ.ГГГГ)
 */
function buildDateTreeCondition(
  columnName: string,
  selectedNodes: string[],
  includeBlank?: boolean,
  columnType?: string  // 'DATE' или 'VARCHAR'
): { sql: string; params: any[] } {
  if (!selectedNodes || selectedNodes.length === 0) {
    return { sql: '', params: [] };
  }

  const isVarChar = columnType === 'VARCHAR' || columnType === 'STRING';

  const dateConditions: string[] = [];
  const params: any[] = [];

  selectedNodes.forEach(node => {
    // Пропускаем некорректные значения (типа "Sun Jan 18")
    if (node.length < 4 || node.includes(' ') || node.includes(':')) {
      log('WARN', `Skipping invalid date node: "${node}"`);
      return;
    }

    if (node.length === 4) {
      // Год: "2024"
      if (isVarChar) {
        dateConditions.push(`YEAR(try_strptime("${columnName}", '%d.%m.%Y')) = ?`);
        params.push(parseInt(node, 10));
      } else {
        dateConditions.push(`YEAR("${columnName}") = ?`);
        params.push(parseInt(node, 10));
      }
    } else if (node.length === 7) {
      // Месяц: "2024-03"
      const [year, month] = node.split('-');
      if (isVarChar) {
        dateConditions.push(`(YEAR(try_strptime("${columnName}", '%d.%m.%Y')) = ? AND MONTH(try_strptime("${columnName}", '%d.%m.%Y')) = ?)`);
        params.push(parseInt(year, 10), parseInt(month, 10));
      } else {
        dateConditions.push(`(YEAR("${columnName}") = ? AND MONTH("${columnName}") = ?)`);
        params.push(parseInt(year, 10), parseInt(month, 10));
      }
    } else if (node.length >= 10) {
      // Конкретная дата: "2001-01-18" или "18.01.2001"
      if (isVarChar) {
        // Проверяем формат
        if (node.includes('-')) {
          // YYYY-MM-DD → конвертируем в DD.MM.YYYY для strptime
          const parts = node.substring(0, 10).split('-');
          const ddmmyyyy = `${parts[2]}.${parts[1]}.${parts[0]}`;
          dateConditions.push(`try_strptime("${columnName}", '%d.%m.%Y') = ?`);
          params.push(ddmmyyyy);
        } else {
          // DD.MM.YYYY
          dateConditions.push(`try_strptime("${columnName}", '%d.%m.%Y') = ?`);
          params.push(node.substring(0, 10));
        }
      } else {
        dateConditions.push(`DATE("${columnName}") = ?`);
        // node может быть "YYYY-MM-DD" — используем как есть
        params.push(node.substring(0, 10));
      }
    }
  });

  if (dateConditions.length === 0) {
    return { sql: '', params: [] };
  }

  let sql = `(${dateConditions.join(' OR ')})`;

  if (includeBlank) {
    sql = `(${sql} OR "${columnName}" IS NULL)`;
  }

  log('DEBUG', `Date tree condition: ${sql}`);
  log('DEBUG', `Date tree params: ${JSON.stringify(params)}`);

  return { sql, params };
}

// ============================================================
// ОБРАБОТКА ЗАПРОСОВ
// ============================================================

function handleQuery(params: {
  limit: number;
  offset: number;
  filters?: Record<string, any>;
  sortColumn?: string;
  sortDirection?: 'ASC' | 'DESC';
  tableName?: string;
}) {
  const database = getDatabase();
  const { limit, offset, filters, sortColumn, sortDirection = 'ASC', tableName = 'enforcement_data' } = params;

  log('INFO', `Query table ${tableName}: limit=${limit}, offset=${offset}, sort=${sortColumn} ${sortDirection}`);
  log('DEBUG', `Filters: ${JSON.stringify(filters)}`);

  const { whereClause, params: whereParams } = buildWhereClause(filters || {});
  const orderByClause = sortColumn
    ? ` ORDER BY "${sortColumn}" ${sortDirection}`
    : '';

  const countQuery = `SELECT COUNT(*) as total FROM ${tableName}${whereClause}`;
  const dataQuery = `SELECT * FROM ${tableName}${whereClause}${orderByClause} LIMIT ? OFFSET ?`;

  // Счётчик
  database.all(countQuery, ...whereParams, (err: any, countResult: any) => {
    if (err) {
      log('ERROR', `Count query error: ${err.message}`);
      log('ERROR', `Count SQL: ${countQuery}`);
      parentPort?.postMessage({ type: 'query-error', error: err.message });
      return;
    }

    const total = Number(countResult?.[0]?.total || 0);
    log('INFO', `Total rows matching filter: ${total}`);

    // Данные — добавляем LIMIT и OFFSET
    const dataParams = [...whereParams, limit, offset];
    log('INFO', `Data SQL: ${dataQuery}`);
    log('DEBUG', `Data params: ${JSON.stringify(dataParams)}`);

    database.all(dataQuery, ...dataParams, (err: any, rows: any) => {
      if (err) {
        log('ERROR', `Data query error: ${err.message}`);
        log('ERROR', `Data SQL: ${dataQuery}`);
        parentPort?.postMessage({ type: 'query-error', error: err.message });
        return;
      }

      const convertedRows = rows?.map((row: any) => {
        const converted: any = {};
        for (const [key, value] of Object.entries(row)) {
          if (typeof value === 'bigint') {
            converted[key] = Number(value);
          } else {
            converted[key] = value;
          }
        }
        return converted;
      }) || [];

      log('INFO', `Returning ${convertedRows.length} rows (page ${Math.floor(offset / limit) + 1} of ${Math.ceil(total / limit)})`);

      const responseType = tableName === 'enriched_results' ? 'query-enriched-success' : 'query-success';

      parentPort?.postMessage({
        type: responseType,
        data: convertedRows,
        total,
        limit,
        offset,
        columns: rows?.[0] ? Object.keys(rows[0]) : [],
      });
    });
  });
}

// ============================================================
// УНИКАЛЬНЫЕ ЗНАЧЕНИЯ (с кешированием)
// ============================================================

function handleGetUniqueValues(column: string, limit: number = 200, currentFilters?: Record<string, any>, tableName: string = 'enforcement_data') {
  const database = getDatabase();

  // Проверяем кеш
  const cacheKey = `${tableName}:${column}:${JSON.stringify(currentFilters || {})}`;
  const cached = uniqueValuesCache[cacheKey];
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    log('DEBUG', `Cache hit for unique values: ${column} in ${tableName}`);
    parentPort?.postMessage({
      type: 'unique-values-success',
      column,
      values: cached.values.slice(0, limit),
      totalUnique: cached.values.length,
      cached: true,
    });
    return;
  }

  const { whereClause, params: whereParams } = buildWhereClause(
    // Исключаем текущую колонку из фильтров
    currentFilters ? Object.fromEntries(
      Object.entries(currentFilters).filter(([key]) => key !== column)
    ) : {}
  );

  // Проверяем тип колонки из кеша, а не из хардкода
  const colType = columnTypesCache[column] || 'VARCHAR';
  const isDate = colType === 'DATE' || colType === 'DATETIME';
  const selectExpr = isDate
    ? `strftime('%Y-%m-%d', "${column}")`
    : `"${column}"`;

  const query = `
    SELECT ${selectExpr} as value, COUNT(*) as count
    FROM ${tableName}
    ${whereClause}
    GROUP BY value
    ORDER BY count DESC
    LIMIT ?
  `;

  log('DEBUG', `Getting unique values for: ${column} from ${tableName}`);

  database.all(query, ...whereParams, limit, (err: any, rows: any) => {
    if (err) {
      log('ERROR', `Unique values error: ${err.message}`);
      parentPort?.postMessage({ type: 'unique-values-error', error: err.message, column });
      return;
    }

    const values = rows?.map((row: any) => ({
      value: String(row.value),
      count: Number(row.count),
    })) || [];

    // Сохраняем в кеш
    uniqueValuesCache[cacheKey] = {
      values,
      timestamp: Date.now(),
    };

    parentPort?.postMessage({
      type: 'unique-values-success',
      column,
      values,
      totalUnique: values.length,
      cached: false,
    });
  });
}

// ============================================================
// ДЕРЕВО ДАТ
// ============================================================

function handleGetDateTree(column: string, currentFilters?: Record<string, any>, tableName: string = 'enforcement_data') {
  const database = getDatabase();

  const { whereClause, params: whereParams } = buildWhereClause(
    // Исключаем текущую колонку из фильтров
    currentFilters ? Object.fromEntries(
      Object.entries(currentFilters).filter(([key]) => key !== column)
    ) : {}
  );

  // Проверяем тип колонки
  const colType = columnTypesCache[column] || 'VARCHAR';
  const isVarChar = colType === 'VARCHAR' || colType === 'STRING';

  const query = isVarChar
    ? `
    SELECT
      YEAR(try_strptime("${column}", '%d.%m.%Y')) as year,
      MONTH(try_strptime("${column}", '%d.%m.%Y')) as month,
      strftime(try_strptime("${column}", '%d.%m.%Y'), '%Y-%m-%d') as date,
      COUNT(*) as count
    FROM ${tableName}
    ${whereClause}
    GROUP BY year, month, date
    HAVING year IS NOT NULL
    ORDER BY year DESC, month DESC, date DESC
  `
    : `
    SELECT
      YEAR("${column}") as year,
      MONTH("${column}") as month,
      strftime("${column}", '%Y-%m-%d') as date,
      COUNT(*) as count
    FROM ${tableName}
    ${whereClause}
    GROUP BY year, month, date
    HAVING year IS NOT NULL
    ORDER BY year DESC, month DESC, date DESC
  `;

  log('DEBUG', `Getting date tree for: ${column} from ${tableName} (type: ${colType})`);

  database.all(query, ...whereParams, (err: any, rows: any) => {
    if (err) {
      log('ERROR', `Date tree error: ${err.message}`);
      parentPort?.postMessage({ type: 'date-tree-error', error: err.message, column });
      return;
    }

    const treeData = rows?.map((row: any) => ({
      year: Number(row.year),
      month: Number(row.month),
      date: String(row.date),
      count: Number(row.count),
    })) || [];

    log('DEBUG', `Date tree: ${treeData.length} rows, sample: ${JSON.stringify(treeData.slice(0, 3))}`);

    parentPort?.postMessage({
      type: 'date-tree-success',
      column,
      treeData,
    });
  });
}

// ============================================================
// ЭКСПОРТ
// ============================================================

function handleExport(params: {
  filters?: Record<string, any>;
  sortColumn?: string;
  sortDirection?: 'ASC' | 'DESC';
}) {
  const database = getDatabase();
  const { filters = {}, sortColumn, sortDirection = 'ASC' } = params;

  const { whereClause, params: whereParams } = buildWhereClause(filters);
  const orderByClause = sortColumn
    ? ` ORDER BY "${sortColumn}" ${sortDirection}`
    : '';

  // Получаем колонки
  database.all(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'enforcement_data'",
    (err: any, columnsResult: any) => {
      if (err) {
        log('ERROR', `Export columns error: ${err.message}`);
        parentPort?.postMessage({ type: 'export-error', error: err.message });
        return;
      }

      const columns = columnsResult?.map((c: any) => c.column_name) || [];
      const dataQuery = `SELECT * FROM enforcement_data${whereClause}${orderByClause}`;

      log('INFO', `Export query: ${dataQuery}`);

      database.all(dataQuery, ...whereParams, (err: any, rows: any) => {
        if (err) {
          log('ERROR', `Export error: ${err.message}`);
          parentPort?.postMessage({ type: 'export-error', error: err.message });
          return;
        }

        const convertedRows = rows?.map((row: any) => {
          const converted: any = {};
          for (const [key, value] of Object.entries(row)) {
            converted[key] = typeof value === 'bigint' ? Number(value) : value;
          }
          return converted;
        }) || [];

        log('INFO', `Export complete: ${convertedRows.length} rows`);

        parentPort?.postMessage({
          type: 'export-success',
          data: convertedRows,
          columns,
        });
      });
    }
  );
}

// ============================================================
// ПОЛУЧЕНИЕ ЛОГОВ
// ============================================================

function handleGetLogs() {
  parentPort?.postMessage({
    type: 'logs-response',
    logs: [...logs],
  });
}

// ============================================================
// ОБРАБОТКА СООБЩЕНИЙ
// ============================================================

if (parentPort) {
  parentPort.on('message', (message: any) => {
    log('DEBUG', `Received: ${message.type}`);

    switch (message.type) {
      case 'init':
        parentPort?.postMessage({ type: 'initialized' });
        break;

      case 'import-csv':
        handleImport(message.filePath);
        break;

      case 'import-companies-xlsx':
        importCompaniesXlsx(message.filePath, message.mode);
        break;

      case 'query':
        handleQuery(message.params);
        break;

      case 'query-companies-db':
        queryCompaniesDb(message.params);
        break;

      case 'query-enriched-results':
        queryEnrichedResults(message.params);
        break;

      case 'get-unique-values':
        handleGetUniqueValues(message.column, message.limit, message.currentFilters, message.tableName);
        break;

      case 'get-date-tree':
        handleGetDateTree(message.column, message.currentFilters, message.tableName);
        break;

      case 'export-data':
        handleExport(message);
        break;

      case 'export-companies-db':
        exportCompaniesDb(message);
        break;

      case 'export-enriched-data':
        exportEnrichedData(message.params);
        break;

      case 'enrich-current-csv':
        enrichCurrentCsv(message.params);
        break;

      case 'save-settings':
        saveSettings(message.settings);
        break;

      case 'load-settings':
        loadSettings();
        break;

      case 'get-logs':
        handleGetLogs();
        break;

      default:
        parentPort?.postMessage({ type: 'unknown-command', command: message.type });
        break;
    }
  });
} else {
  console.error('DuckDB Worker: parentPort is null');
}
