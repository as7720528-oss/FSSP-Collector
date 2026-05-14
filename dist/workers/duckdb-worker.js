"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const worker_threads_1 = require("worker_threads");
const duckdb = __importStar(require("duckdb"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const XLSX = __importStar(require("xlsx"));
// ============================================================
// SSP Collector — DuckDB Worker (расширен для компаний и обогащения)
// - Дисковый DuckDB
// - импорт XLSX
// - база companies_db
// - обогащение CSV
// - сохранение настроек
// ============================================================
let db = null;
let isDiskBacked = false;
let settingsPath = '';
let settingsCache = null;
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
function getDatabase() {
    if (!db) {
        try {
            const databasePath = getDatabasePath();
            log('INFO', `DuckDB: Attempting to open database at ${databasePath}`);
            db = new duckdb.Database(databasePath);
            isDiskBacked = true;
            log('INFO', `DuckDB: disk-backed database created successfully`);
        }
        catch (e) {
            log('WARN', `DuckDB: disk-backed failed, switching to in-memory mode: ${e}`);
            db = new duckdb.Database(':memory:');
            isDiskBacked = false;
        }
    }
    return db;
}
function getCompaniesDbColumns(callback) {
    const database = getDatabase();
    database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'companies_db'", (err, rows) => {
        if (err || !rows) {
            callback([]);
            return;
        }
        callback(rows.map((row) => row.column_name));
    });
}
const uniqueValuesCache = {};
const CACHE_TTL = 5 * 60 * 1000; // 5 минут
// --- Кеш типов колонок ---
const columnTypesCache = {};
// --- Логирование ---
const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const LOG_SOURCE = 'DuckDB Worker';
const logs = [];
const MAX_LOGS = 1000;
function log(level, message) {
    const entry = {
        timestamp: new Date().toISOString(),
        level,
        source: LOG_SOURCE,
        message,
    };
    logs.push(entry);
    if (logs.length > MAX_LOGS)
        logs.shift();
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
function handleImport(filePath) {
    const database = getDatabase();
    // Очистка кеша при новом импорте
    Object.keys(uniqueValuesCache).forEach(k => delete uniqueValuesCache[k]);
    // Escape single quotes in file path for SQL
    const escapedPath = filePath.replace(/'/g, "''");
    log('INFO', `Starting CSV import from: ${filePath}`);
    worker_threads_1.parentPort?.postMessage({ type: 'import-progress', progress: 'Чтение CSV...' });
    // Попытка 1: автоопределение типов
    database.all(`CREATE OR REPLACE TABLE enforcement_data AS SELECT * FROM read_csv_auto('${escapedPath}')`, (err) => {
        if (err) {
            log('WARN', `Import error (trying with all_varchar=true): ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'import-progress', progress: 'Импорт в текстовом режиме...' });
            // Попытка 2: все колонки как VARCHAR
            database.all(`CREATE OR REPLACE TABLE enforcement_data AS SELECT * FROM read_csv_auto('${escapedPath}', all_varchar=true)`, (err2) => {
                if (err2) {
                    log('ERROR', `Import failed: ${err2.message}`);
                    worker_threads_1.parentPort?.postMessage({ type: 'import-error', error: err2.message });
                    return;
                }
                log('INFO', 'Import completed with all_varchar=true');
                finishImport(database);
            });
            return;
        }
        // Успешный импорт — проверяем и конвертируем колонки дат
        log('INFO', 'Import completed with auto-detection');
        finishImport(database);
    });
}
/**
 * Преобразует колонки дат из строкового формата в DATE
 * Поддерживаемые форматы: ДД.ММ.ГГГГ, ДД-ММ-ГГГГ
 * Если не удалось конвертировать — оставляем как VARCHAR,
 * но добавляем виртуальные колонки для сортировки/фильтрации
 */
function fixDateColumns(database, callback) {
    // Находим колонки, похожие на даты
    database.all("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'enforcement_data'", (err, columns) => {
        if (err) {
            log('ERROR', `Error getting columns: ${err.message}`);
            callback();
            return;
        }
        const dateColumns = [];
        columns.forEach((c) => {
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
                '%d.%m.%Y', // 27.03.2026
                '%Y-%m-%d', // 2026-03-27
                '%d-%m-%Y', // 27-03-2026
            ];
            tryConvertColumn(colName, formats, 0, () => {
                completed++;
                if (completed === dateColumns.length) {
                    callback();
                }
            });
        });
    });
}
/**
 * Рекурсивно пробуем разные форматы для конвертации колонки
 */
function tryConvertColumn(colName, formats, idx, callback) {
    const database = getDatabase();
    if (idx >= formats.length) {
        // Все форматы попробовали — оставляем как VARCHAR
        log('WARN', `Date column "${colName}" could not be converted from any format. Keeping as VARCHAR.`);
        callback();
        return;
    }
    const fmt = formats[idx];
    const sql = `ALTER TABLE enforcement_data ALTER COLUMN "${colName}" TYPE DATE USING strptime("${colName}", '${fmt}')`;
    database.all(sql, (err) => {
        if (err) {
            // Этот формат не подошёл — пробуем следующий
            log('DEBUG', `Date column "${colName}" format ${fmt} failed: ${err.message}`);
            tryConvertColumn(colName, formats, idx + 1, callback);
        }
        else {
            log('INFO', `Date column "${colName}" converted to DATE with format ${fmt}`);
            callback();
        }
    });
}
function finishImport(database) {
    worker_threads_1.parentPort?.postMessage({ type: 'import-progress', progress: 'Подсчёт строк...' });
    database.all('SELECT COUNT(*) as total FROM enforcement_data', (err, rows) => {
        if (err) {
            log('ERROR', `Count error: ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'import-error', error: err.message });
            return;
        }
        const total = Number(rows?.[0]?.total || 0);
        log('INFO', `Import completed. Total rows: ${total}`);
        // Получаем колонки
        database.all("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'enforcement_data'", (err, columns) => {
            if (err) {
                log('ERROR', `Columns error: ${err.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'import-error', error: err.message });
                return;
            }
            const columnNames = columns?.map((c) => c.column_name) || [];
            // Сохраняем типы колонок в кеш
            columns?.forEach((c) => {
                columnTypesCache[c.column_name] = c.data_type;
            });
            worker_threads_1.parentPort?.postMessage({ type: 'import-progress', progress: 'Преобразование дат...' });
            // Преобразуем строковые даты в DATE
            fixDateColumns(database, () => {
                worker_threads_1.parentPort?.postMessage({ type: 'import-progress', progress: 'Создание индексов...' });
                // Создаём индексы
                createIndexes(database, () => {
                    log('INFO', 'Indexes created');
                    worker_threads_1.parentPort?.postMessage({
                        type: 'import-success',
                        totalRows: total,
                        columns: columnNames,
                        isDiskBacked,
                    });
                });
            });
        });
    });
}
function createIndexes(database, callback) {
    const indexes = [
        "CREATE INDEX IF NOT EXISTS idx_inn ON enforcement_data(\"Debtor TIN\")",
        "CREATE INDEX IF NOT EXISTS idx_department ON enforcement_data(\"Departments of bailiffs\")",
        "CREATE INDEX IF NOT EXISTS idx_debtor ON enforcement_data(\"The name of the debtor\")",
        "CREATE INDEX IF NOT EXISTS idx_date_proceeding ON enforcement_data(\"Date of the institution of proceeding\")",
        "CREATE INDEX IF NOT EXISTS idx_date_document ON enforcement_data(\"Date of the executive document\")",
    ];
    let completed = 0;
    indexes.forEach((sql) => {
        database.all(sql, (err) => {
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
function quoteIdentifier(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}
function normalizeInnValue(value) {
    if (value === null || value === undefined)
        return '';
    // Удаляем всё кроме цифр и убираем ведущие нули для надежного сравнения
    return String(value).replace(/\D/g, '').replace(/^0+/, '');
}
function normalizeInnSql(expr) {
    const digits = `regexp_replace(coalesce(${expr}, ''), '[^0-9]', '')`;
    // Убираем ведущие нули в SQL аналогично normalizeInnValue
    return `ltrim(${digits}, '0')`;
}
function migrateCompaniesTable(database, existingColumns, normalizedColumns, callback) {
    const effectiveExisting = existingColumns.filter((name) => name !== 'row_id');
    const targetColumns = Array.from(new Set([...effectiveExisting, ...normalizedColumns]));
    const tempTable = 'companies_db_migration';
    const createColumns = targetColumns
        .map((col) => `${quoteIdentifier(col)} VARCHAR`)
        .join(', ');
    const insertColumns = effectiveExisting.map(quoteIdentifier).join(', ');
    const selectColumns = effectiveExisting.map(quoteIdentifier).join(', ');
    const createSql = `CREATE TABLE ${tempTable} (${createColumns})`;
    database.all(`DROP TABLE IF EXISTS ${tempTable}`, (dropTmpErr) => {
        if (dropTmpErr) {
            log('WARN', `Failed to drop temp migration table: ${dropTmpErr.message}`);
        }
        database.all(createSql, (createErr) => {
            if (createErr) {
                log('ERROR', `Failed to create temp companies table: ${createErr.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: createErr.message });
                return;
            }
            const copyRows = () => {
                if (effectiveExisting.length === 0) {
                    return finishRename();
                }
                const insertSql = `INSERT INTO ${tempTable} (${insertColumns}) SELECT ${selectColumns} FROM companies_db`;
                database.all(insertSql, (insertErr) => {
                    if (insertErr) {
                        log('ERROR', `Failed to migrate rows from old companies_db: ${insertErr.message}`);
                        worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: insertErr.message });
                        return;
                    }
                    finishRename();
                });
            };
            const finishRename = () => {
                database.all('DROP TABLE companies_db', (dropErr) => {
                    if (dropErr) {
                        log('ERROR', `Failed to drop legacy companies_db during migration: ${dropErr.message}`);
                        worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: dropErr.message });
                        return;
                    }
                    database.all(`ALTER TABLE ${tempTable} RENAME TO companies_db`, (renameErr) => {
                        if (renameErr) {
                            log('ERROR', `Failed to rename migrated companies table: ${renameErr.message}`);
                            worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: renameErr.message });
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
        }
        else {
            settingsCache = {};
        }
    }
    catch (error) {
        log('WARN', `Failed to load settings: ${error.message}`);
        settingsCache = {};
    }
    worker_threads_1.parentPort?.postMessage({ type: 'settings-loaded', settings: settingsCache });
}
function saveSettings(settings) {
    try {
        if (!settingsPath)
            getDatabasePath();
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
        settingsCache = settings;
        worker_threads_1.parentPort?.postMessage({ type: 'settings-saved' });
    }
    catch (error) {
        log('ERROR', `Failed to save settings: ${error.message}`);
        worker_threads_1.parentPort?.postMessage({ type: 'settings-saved', error: error.message });
    }
}
function ensureCompaniesTable(database, columns, callback) {
    const normalizedColumns = [...columns, 'normalized_inn'];
    log('INFO', `Creating companies_db table if not exists`);
    log('DEBUG', `Columns to create: ${JSON.stringify(normalizedColumns)}`);
    database.all("CREATE TABLE IF NOT EXISTS companies_db (normalized_inn VARCHAR)", (err) => {
        if (err) {
            log('ERROR', `Create companies_db failed: ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: err.message });
            return;
        }
        log('DEBUG', `Table companies_db created/exists`);
        database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'companies_db'", (err2, rows) => {
            if (err2) {
                log('ERROR', `Read companies_db columns failed: ${err2.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: err2.message });
                return;
            }
            const existing = (rows || []).map((row) => row.column_name);
            log('DEBUG', `Existing columns in companies_db: ${JSON.stringify(existing)}`);
            const hasRowId = existing.includes('row_id');
            const effectiveExisting = existing.filter((name) => name !== 'row_id');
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
                    database.all(`ALTER TABLE companies_db ADD COLUMN ${quoteIdentifier(col)} VARCHAR`, (err3) => {
                        if (err3) {
                            log('WARN', `Add column ${col} skipped: ${err3.message}`);
                        }
                        else {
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
                database.all('ALTER TABLE companies_db DROP COLUMN row_id', (dropErr) => {
                    if (dropErr) {
                        log('WARN', `Drop row_id skipped: ${dropErr.message}`);
                        log('INFO', 'Attempting migration to remove row_id from companies_db');
                        migrateCompaniesTable(database, existing, normalizedColumns, continueWithColumns);
                        return;
                    }
                    log('DEBUG', 'Dropped legacy row_id column from companies_db');
                    continueWithColumns();
                });
            }
            else {
                continueWithColumns();
            }
        });
    });
}
function createCompaniesIndexes(database, callback) {
    database.all("CREATE INDEX IF NOT EXISTS idx_companies_normalized_inn ON companies_db(normalized_inn)", (err) => {
        if (err) {
            log('DEBUG', `Companies index creation skipped: ${err.message}`);
        }
        callback();
    });
}
function parseXlsxToRows(filePath) {
    const workbook = XLSX.readFile(filePath, { cellDates: true, cellText: false, raw: true });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) {
        throw new Error('Нет листа в XLSX');
    }
    const sheet = workbook.Sheets[sheetName];
    const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    const headers = [];
    for (let col = range.s.c; col <= range.e.c; col += 1) {
        const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r, c: col })];
        const value = cell ? String(cell.v ?? cell.w ?? '').trim() : '';
        headers.push(value || `Column${col + 1}`);
    }
    const rows = [];
    for (let row = range.s.r + 1; row <= range.e.r; row += 1) {
        const data = {};
        let rowHasData = false;
        for (let col = range.s.c; col <= range.e.c; col += 1) {
            const header = headers[col - range.s.c];
            const cell = sheet[XLSX.utils.encode_cell({ r: row, c: col })];
            let value = '';
            if (cell) {
                // Используем raw value если доступно, иначе преобразованное
                value = cell.v ?? cell.w ?? '';
                // Конвертируем в строку для консистентности
                if (value !== '' && value !== null && value !== undefined) {
                    value = String(value).trim();
                }
                else {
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
function upsertCompaniesRows(database, rows, columns, callback) {
    const insertColumns = [...columns, 'normalized_inn'];
    const placeholders = insertColumns.map(() => '?').join(', ');
    const insertSql = `INSERT INTO companies_db (${insertColumns.map(quoteIdentifier).join(', ')}) VALUES (${placeholders})`;
    log('DEBUG', `upsertCompaniesRows: ${rows.length} rows, ${insertColumns.length} columns`);
    let finished = false;
    function finishWithError(error) {
        if (finished)
            return;
        finished = true;
        const message = error?.message || String(error);
        log('ERROR', `Companies import failed: ${message}`);
        database.all('ROLLBACK', (rollbackError) => {
            if (rollbackError) {
                log('ERROR', `Rollback failed: ${rollbackError.message}`);
            }
            else {
                log('INFO', 'Transaction rolled back');
            }
            worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: message });
            callback(error);
        });
    }
    function insertRow(index) {
        if (finished)
            return;
        if (index >= rows.length) {
            database.all('COMMIT', (commitError) => {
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
            database.all(insertSql, ...values, (insertError) => {
                if (insertError) {
                    finishWithError(insertError);
                    return;
                }
                insertRow(index + 1);
            });
        }
        if (normalized) {
            database.all('DELETE FROM companies_db WHERE normalized_inn = ?', [normalized], (deleteError) => {
                if (deleteError) {
                    finishWithError(deleteError);
                    return;
                }
                executeInsert();
            });
        }
        else {
            executeInsert();
        }
    }
    database.all('BEGIN TRANSACTION', (beginError) => {
        if (beginError) {
            finishWithError(beginError);
            return;
        }
        log('DEBUG', `Starting to insert ${rows.length} company rows`);
        insertRow(0);
    });
}
function importCompaniesXlsx(filePath, mode) {
    const database = getDatabase();
    let parsed;
    try {
        log('INFO', `Parsing XLSX file: ${filePath}`);
        parsed = parseXlsxToRows(filePath);
        log('INFO', `Successfully parsed XLSX: ${parsed.rows.length} rows, ${parsed.headers.length} columns`);
        log('DEBUG', `Headers: ${JSON.stringify(parsed.headers)}`);
    }
    catch (error) {
        const errorMessage = error?.message || String(error);
        log('ERROR', `Failed to parse XLSX: ${errorMessage}`);
        if (error?.stack) {
            log('ERROR', `XLSX parse stack: ${error.stack}`);
        }
        worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: errorMessage, stack: error?.stack });
        return;
    }
    const rows = parsed.rows;
    const headers = parsed.headers;
    function insertRows() {
        upsertCompaniesRows(database, rows, headers, (error) => {
            if (error) {
                return;
            }
            createCompaniesIndexes(database, () => {
                log('INFO', `Companies import completed: ${rows.length} rows, ${headers.length} columns`);
                worker_threads_1.parentPort?.postMessage({ type: 'companies-import-success', totalRows: rows.length, columns: headers, isDiskBacked });
            });
        });
    }
    if (mode === 'replace') {
        log('INFO', 'Dropping existing companies_db table (replace mode)');
        database.all('DROP TABLE IF EXISTS companies_db', (dropError) => {
            if (dropError) {
                log('ERROR', `Drop companies_db failed: ${dropError.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'companies-import-error', error: dropError.message });
                return;
            }
            log('INFO', 'Creating new companies_db table');
            ensureCompaniesTable(database, headers, insertRows);
        });
    }
    else {
        log('INFO', 'Appending to existing companies_db table (append mode)');
        ensureCompaniesTable(database, headers, insertRows);
    }
}
function queryCompaniesDb(params) {
    const database = getDatabase();
    const filters = params.filters || {};
    const sortColumn = params.sortColumn;
    const sortDirection = params.sortDirection || 'ASC';
    const limit = Number(params.limit) || 1000;
    const offset = Number(params.offset) || 0;
    const { whereClause, params: whereParams } = buildWhereClause(filters);
    const orderByClause = sortColumn ? ` ORDER BY ${quoteIdentifier(sortColumn)} ${sortDirection}` : '';
    const query = `SELECT * FROM companies_db${whereClause}${orderByClause} LIMIT ${limit} OFFSET ${offset}`;
    database.all(query, ...whereParams, (err, rows) => {
        if (err) {
            worker_threads_1.parentPort?.postMessage({ type: 'query-companies-error', error: err.message });
            return;
        }
        database.all(`SELECT COUNT(*) as total FROM companies_db${whereClause}`, ...whereParams, (countErr, countRows) => {
            if (countErr) {
                worker_threads_1.parentPort?.postMessage({ type: 'query-companies-error', error: countErr.message });
                return;
            }
            const total = Number(countRows?.[0]?.total || 0);
            worker_threads_1.parentPort?.postMessage({ type: 'query-companies-success', data: rows || [], total, columns: rows?.[0] ? Object.keys(rows[0]) : [] });
        });
    });
}
function exportCompaniesDb(params) {
    const database = getDatabase();
    const filters = params.filters || {};
    const { whereClause, params: whereParams } = buildWhereClause(filters);
    const query = `SELECT * FROM companies_db${whereClause}`;
    database.all(query, ...whereParams, (err, rows) => {
        if (err) {
            worker_threads_1.parentPort?.postMessage({ type: 'export-companies-error', error: err.message });
            return;
        }
        worker_threads_1.parentPort?.postMessage({ type: 'export-companies-success', data: rows || [], columns: rows?.[0] ? Object.keys(rows[0]) : [] });
    });
}
function queryEnrichedResults(params) {
    params.tableName = 'enriched_results';
    handleQuery(params);
}
function getEnrichedColumns(callback) {
    const database = getDatabase();
    database.all("SELECT table_name FROM information_schema.tables WHERE table_name = 'enriched_results'", (err, rows) => {
        if (err || !rows || rows.length === 0) {
            callback([], false);
            return;
        }
        database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'enriched_results'", (err2, cols) => {
            if (err2 || !cols) {
                callback([], false);
                return;
            }
            callback(cols.map((row) => row.column_name), true);
        });
    });
}
function exportEnrichedData(params) {
    const database = getDatabase();
    const search = String(params.search || '').trim();
    getEnrichedColumns((columns, exists) => {
        if (!exists) {
            worker_threads_1.parentPort?.postMessage({ type: 'export-success', data: [], columns: [] });
            return;
        }
        const searchClause = search && columns.length
            ? ` WHERE ${columns.map((col) => `${quoteIdentifier(col)} ILIKE ?`).join(' OR ')}`
            : '';
        const searchParams = search && columns.length ? Array(columns.length).fill(`%${search}%`) : [];
        const query = `SELECT * FROM enriched_results${searchClause}`;
        database.all(query, ...searchParams, (err, rows) => {
            if (err) {
                worker_threads_1.parentPort?.postMessage({ type: 'export-error', error: err.message });
                return;
            }
            worker_threads_1.parentPort?.postMessage({ type: 'export-success', data: rows || [], columns: rows?.[0] ? Object.keys(rows[0]) : [] });
        });
    });
}
function enrichCurrentCsv(params) {
    getCompaniesDbColumns((dbColumns) => {
        const database = getDatabase();
        const { debtorInnColumn, creditorInnColumn, companyInnColumn, selectedCompanyColumns } = params;
        const selectedColumns = Array.isArray(selectedCompanyColumns) ? selectedCompanyColumns : [];
        if (!debtorInnColumn || !creditorInnColumn || !companyInnColumn || selectedColumns.length === 0) {
            worker_threads_1.parentPort?.postMessage({ type: 'enrich-error', error: 'Не заданы ключи или столбцы для обогащения' });
            return;
        }
        const debtorExpr = normalizeInnSql(`e.${quoteIdentifier(debtorInnColumn)}`);
        const creditorExpr = normalizeInnSql(`e.${quoteIdentifier(creditorInnColumn)}`);
        const companyExpr = normalizeInnSql(`c_d.${quoteIdentifier(companyInnColumn)}`);
        const companyExpr2 = normalizeInnSql(`c_c.${quoteIdentifier(companyInnColumn)}`);
        const debtorFields = [];
        selectedColumns.forEach((col) => {
            debtorFields.push(`c_d.${quoteIdentifier(col)} AS ${quoteIdentifier(`debtor_${col}`)}`);
            const linkCol = `__link_${col}`;
            if (dbColumns.includes(linkCol)) {
                debtorFields.push(`c_d.${quoteIdentifier(linkCol)} AS ${quoteIdentifier(`debtor___link_${col}`)}`);
            }
        });
        const creditorFields = [];
        selectedColumns.forEach((col) => {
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
        database.all(sql, (err) => {
            if (err) {
                log('ERROR', `Enrichment SQL failed: ${err.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'enrich-error', error: err.message });
                return;
            }
            database.all('SELECT COUNT(*) as total FROM enriched_results', (countErr, countRows) => {
                if (countErr) {
                    worker_threads_1.parentPort?.postMessage({ type: 'enrich-error', error: countErr.message });
                    return;
                }
                const total = Number(countRows?.[0]?.total || 0);
                log('INFO', `Enrichment completed. Total enriched rows: ${total}`);
                worker_threads_1.parentPort?.postMessage({ type: 'enrich-success', totalRows: total });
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
function buildWhereClause(filters) {
    const conditions = [];
    const params = [];
    if (!filters)
        return { whereClause: '', params: [] };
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
function buildColumnCondition(columnName, filter) {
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
function buildTextCondition(columnName, mode, values, includeBlank) {
    const parts = [];
    const params = [];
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
    if (parts.length === 0)
        return { sql: '', params: [] };
    const sql = parts.length > 1
        ? `(${parts.join(' OR ')})`
        : parts[0];
    return { sql, params };
}
/**
 * Числовой фильтр
 */
function buildNumericCondition(columnName, mode, filter, includeBlank) {
    const parts = [];
    const params = [];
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
    if (parts.length === 0)
        return { sql: '', params: [] };
    const sql = parts.length > 1
        ? `(${parts.join(' OR ')})`
        : parts[0];
    return { sql, params };
}
/**
 * Фильтр дат
 */
function buildDateCondition(columnName, mode, filter, includeBlank) {
    const parts = [];
    const params = [];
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
    if (parts.length === 0)
        return { sql: '', params: [] };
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
function buildDateTreeCondition(columnName, selectedNodes, includeBlank, columnType // 'DATE' или 'VARCHAR'
) {
    if (!selectedNodes || selectedNodes.length === 0) {
        return { sql: '', params: [] };
    }
    const isVarChar = columnType === 'VARCHAR' || columnType === 'STRING';
    const dateConditions = [];
    const params = [];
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
            }
            else {
                dateConditions.push(`YEAR("${columnName}") = ?`);
                params.push(parseInt(node, 10));
            }
        }
        else if (node.length === 7) {
            // Месяц: "2024-03"
            const [year, month] = node.split('-');
            if (isVarChar) {
                dateConditions.push(`(YEAR(try_strptime("${columnName}", '%d.%m.%Y')) = ? AND MONTH(try_strptime("${columnName}", '%d.%m.%Y')) = ?)`);
                params.push(parseInt(year, 10), parseInt(month, 10));
            }
            else {
                dateConditions.push(`(YEAR("${columnName}") = ? AND MONTH("${columnName}") = ?)`);
                params.push(parseInt(year, 10), parseInt(month, 10));
            }
        }
        else if (node.length >= 10) {
            // Конкретная дата: "2001-01-18" или "18.01.2001"
            if (isVarChar) {
                // Проверяем формат
                if (node.includes('-')) {
                    // YYYY-MM-DD → конвертируем в DD.MM.YYYY для strptime
                    const parts = node.substring(0, 10).split('-');
                    const ddmmyyyy = `${parts[2]}.${parts[1]}.${parts[0]}`;
                    dateConditions.push(`try_strptime("${columnName}", '%d.%m.%Y') = ?`);
                    params.push(ddmmyyyy);
                }
                else {
                    // DD.MM.YYYY
                    dateConditions.push(`try_strptime("${columnName}", '%d.%m.%Y') = ?`);
                    params.push(node.substring(0, 10));
                }
            }
            else {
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
function handleQuery(params) {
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
    database.all(countQuery, ...whereParams, (err, countResult) => {
        if (err) {
            log('ERROR', `Count query error: ${err.message}`);
            log('ERROR', `Count SQL: ${countQuery}`);
            worker_threads_1.parentPort?.postMessage({ type: 'query-error', error: err.message });
            return;
        }
        const total = Number(countResult?.[0]?.total || 0);
        log('INFO', `Total rows matching filter: ${total}`);
        // Данные — добавляем LIMIT и OFFSET
        const dataParams = [...whereParams, limit, offset];
        log('INFO', `Data SQL: ${dataQuery}`);
        log('DEBUG', `Data params: ${JSON.stringify(dataParams)}`);
        database.all(dataQuery, ...dataParams, (err, rows) => {
            if (err) {
                log('ERROR', `Data query error: ${err.message}`);
                log('ERROR', `Data SQL: ${dataQuery}`);
                worker_threads_1.parentPort?.postMessage({ type: 'query-error', error: err.message });
                return;
            }
            const convertedRows = rows?.map((row) => {
                const converted = {};
                for (const [key, value] of Object.entries(row)) {
                    if (typeof value === 'bigint') {
                        converted[key] = Number(value);
                    }
                    else {
                        converted[key] = value;
                    }
                }
                return converted;
            }) || [];
            log('INFO', `Returning ${convertedRows.length} rows (page ${Math.floor(offset / limit) + 1} of ${Math.ceil(total / limit)})`);
            const responseType = tableName === 'enriched_results' ? 'query-enriched-success' : 'query-success';
            worker_threads_1.parentPort?.postMessage({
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
function handleGetUniqueValues(column, limit = 200, currentFilters, tableName = 'enforcement_data') {
    const database = getDatabase();
    // Проверяем кеш
    const cacheKey = `${tableName}:${column}:${JSON.stringify(currentFilters || {})}`;
    const cached = uniqueValuesCache[cacheKey];
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
        log('DEBUG', `Cache hit for unique values: ${column} in ${tableName}`);
        worker_threads_1.parentPort?.postMessage({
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
    currentFilters ? Object.fromEntries(Object.entries(currentFilters).filter(([key]) => key !== column)) : {});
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
    database.all(query, ...whereParams, limit, (err, rows) => {
        if (err) {
            log('ERROR', `Unique values error: ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'unique-values-error', error: err.message, column });
            return;
        }
        const values = rows?.map((row) => ({
            value: String(row.value),
            count: Number(row.count),
        })) || [];
        // Сохраняем в кеш
        uniqueValuesCache[cacheKey] = {
            values,
            timestamp: Date.now(),
        };
        worker_threads_1.parentPort?.postMessage({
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
function handleGetDateTree(column, currentFilters, tableName = 'enforcement_data') {
    const database = getDatabase();
    const { whereClause, params: whereParams } = buildWhereClause(
    // Исключаем текущую колонку из фильтров
    currentFilters ? Object.fromEntries(Object.entries(currentFilters).filter(([key]) => key !== column)) : {});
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
    database.all(query, ...whereParams, (err, rows) => {
        if (err) {
            log('ERROR', `Date tree error: ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'date-tree-error', error: err.message, column });
            return;
        }
        const treeData = rows?.map((row) => ({
            year: Number(row.year),
            month: Number(row.month),
            date: String(row.date),
            count: Number(row.count),
        })) || [];
        log('DEBUG', `Date tree: ${treeData.length} rows, sample: ${JSON.stringify(treeData.slice(0, 3))}`);
        worker_threads_1.parentPort?.postMessage({
            type: 'date-tree-success',
            column,
            treeData,
        });
    });
}
// ============================================================
// ЭКСПОРТ
// ============================================================
function handleExport(params) {
    const database = getDatabase();
    const { filters = {}, sortColumn, sortDirection = 'ASC' } = params;
    const { whereClause, params: whereParams } = buildWhereClause(filters);
    const orderByClause = sortColumn
        ? ` ORDER BY "${sortColumn}" ${sortDirection}`
        : '';
    // Получаем колонки
    database.all("SELECT column_name FROM information_schema.columns WHERE table_name = 'enforcement_data'", (err, columnsResult) => {
        if (err) {
            log('ERROR', `Export columns error: ${err.message}`);
            worker_threads_1.parentPort?.postMessage({ type: 'export-error', error: err.message });
            return;
        }
        const columns = columnsResult?.map((c) => c.column_name) || [];
        const dataQuery = `SELECT * FROM enforcement_data${whereClause}${orderByClause}`;
        log('INFO', `Export query: ${dataQuery}`);
        database.all(dataQuery, ...whereParams, (err, rows) => {
            if (err) {
                log('ERROR', `Export error: ${err.message}`);
                worker_threads_1.parentPort?.postMessage({ type: 'export-error', error: err.message });
                return;
            }
            const convertedRows = rows?.map((row) => {
                const converted = {};
                for (const [key, value] of Object.entries(row)) {
                    converted[key] = typeof value === 'bigint' ? Number(value) : value;
                }
                return converted;
            }) || [];
            log('INFO', `Export complete: ${convertedRows.length} rows`);
            worker_threads_1.parentPort?.postMessage({
                type: 'export-success',
                data: convertedRows,
                columns,
            });
        });
    });
}
// ============================================================
// ПОЛУЧЕНИЕ ЛОГОВ
// ============================================================
function handleGetLogs() {
    worker_threads_1.parentPort?.postMessage({
        type: 'logs-response',
        logs: [...logs],
    });
}
// ============================================================
// ОБРАБОТКА СООБЩЕНИЙ
// ============================================================
if (worker_threads_1.parentPort) {
    worker_threads_1.parentPort.on('message', (message) => {
        log('DEBUG', `Received: ${message.type}`);
        switch (message.type) {
            case 'init':
                worker_threads_1.parentPort?.postMessage({ type: 'initialized' });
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
                worker_threads_1.parentPort?.postMessage({ type: 'unknown-command', command: message.type });
                break;
        }
    });
}
else {
    console.error('DuckDB Worker: parentPort is null');
}
