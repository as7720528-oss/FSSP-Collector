// ============================================================
// SSP Collector — Renderer (полностью переписан)
// - Новая система фильтров с AND-логикой
// - Popup фильтры: текст, числа, даты, дерево дат
// - Индикаторы активных фильтров
// - Экспорт XLSX с форматированием
// ============================================================

const { createGrid } = agGrid;

// --- Модули загружаются через script теги в index.html ---
// formatting и columnMetadata доступны как глобальные переменные

// --- Состояние приложения ---
let gridApi = null;
let totalRows = 0;
let filteredRows = 0;
let currentPage = 0;
const pageSize = 1000;

let allColumnNames = [];
let columnMetadataMap = {};

// --- Состояние фильтров ---
let currentFilters = {};
let currentSort = { column: null, direction: 'ASC' };
let activeFilterColumns = new Set();

const currentFiltersByView = {
  csv: {},
  companies: {},
  enriched: {},
};
const currentSortByView = {
  csv: { column: null, direction: 'ASC' },
  companies: { column: null, direction: 'ASC' },
  enriched: { column: null, direction: 'ASC' },
};
const activeFilterColumnsByView = {
  csv: new Set(),
  companies: new Set(),
  enriched: new Set(),
};

let currentTab = 'main';
let currentView = 'csv';
let companiesColumns = [];
let companiesSelectedColumns = [];
let companiesColumnOrder = [];
let companiesLoaded = false;
let savedSettings = {
  debtorInnColumn: '',
  creditorInnColumn: '',
  companyInnColumn: '',
  selectedCompanyColumns: [],
  columnOrder: [],
};
let enrichedSearchText = '';

// --- Состояние дерева дат ---
let currentDateTree = {};
let currentDateTreeColumn = null;
let dateTreeSelectedKeys = new Set();
let dateTreeExpandedKeys = new Set(); // Новые: какие узлы раскрыты

// ============================================================
// ИНИЦИАЛИЗАЦИЯ
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
  const gridDiv = document.querySelector('#grid');

  const gridOptions = {
    columnDefs: [],
    rowData: [],
    pagination: false,
    domLayout: 'normal',
    animateRows: true,
    enableCellTextSelection: true,
    theme: 'legacy',
    defaultColDef: {
      filter: false,
      sortable: true,
      resizable: true,
    },
    onGridReady: (params) => {
      // Используем MutationObserver для надёжного отслеживания появления заголовков
      setupFilterButtonObserver();
    },
    localeText: {
      contains: 'Содержит',
      notContains: 'Не содержит',
      equals: 'Равно',
      notEqual: 'Не равно',
      blank: 'Пусто',
      notBlank: 'Не пусто',
      empty: 'Выберите',
      sortBy: 'Сортировать по ',
      sortByAscending: 'Сортировать по возрастанию',
      sortByDescending: 'Сортировать по убыванию',
      page: 'Страница',
      more: 'Ещё',
      to: 'до',
      of: 'из',
      next: 'Вперёд',
      last: 'Последняя',
      first: 'Первая',
      previous: 'Назад',
      loadingOoo: 'Загрузка...',
      noRowsToShow: 'Нет данных для отображения',
      searchOoo: 'Поиск...',
      selectAll: 'Выбрать все',
      search: 'Поиск',
      reset: 'Сбросить',
      yes: 'Да',
      no: 'Нет',
      andCondition: 'И',
      orCondition: 'ИЛИ',
    },
  };

  gridApi = createGrid(gridDiv, gridOptions);

  // Подписка на сообщения от Worker
  window.electronAPI.onDuckdbWorkerMessage((_event, message) => {
    console.log('Renderer received:', message.type);

    switch (message.type) {
      case 'import-progress':
        setStatus(message.progress);
        break;

      case 'import-success':
        onImportSuccess(message);
        break;

      case 'import-error':
        setStatus(`Ошибка импорта: ${message.error}`);
        setLoading(false);
        break;

      case 'query-success':
        onQuerySuccess(message);
        break;

      case 'query-error':
        setStatus(`Ошибка запроса: ${message.error}`);
        setLoading(false);
        console.error('Query error:', message.error);
        break;

      case 'unique-values-success':
        onUniqueValuesSuccess(message);
        break;

      case 'unique-values-error':
        console.error('Unique values error:', message.error);
        if (window._filterPopupCallback) {
          window._filterPopupCallback({ error: message.error });
        }
        break;

      case 'date-tree-success':
        onDateTreeSuccess(message);
        break;

        case 'date-tree-error':
        console.error('Date tree error:', message.error);
        if (window._filterPopupCallback) {
          window._filterPopupCallback({ error: message.error });
        }
        break;

      case 'export-success':
        setStatus(`Экспорт ${message.data.length} строк...`);
        exportToXlsx(message.data, message.columns);
        break;

      case 'export-error':
        setStatus(`Ошибка экспорта: ${message.error}`);
        setLoading(false);
        console.error('Export error:', message.error);
        break;

      case 'companies-import-progress':
        setStatus(message.progress);
        break;

      case 'companies-import-success':
        onCompaniesImportSuccess(message);
        break;

      case 'companies-import-error':
        setStatus(`Ошибка импорта компаний: ${message.error}`);
        setLoading(false);
        break;

      case 'query-companies-success':
        onCompaniesQuerySuccess(message);
        break;

      case 'query-companies-error':
        setStatus(`Ошибка запроса базы компаний: ${message.error}`);
        setLoading(false);
        console.error('Companies query error:', message.error);
        break;

      case 'export-companies-success':
        setStatus(`Экспорт ${message.data.length} строк...`);
        exportToXlsx(message.data, message.columns);
        break;

      case 'export-companies-error':
        setStatus(`Ошибка экспорта компаний: ${message.error}`);
        setLoading(false);
        console.error('Companies export error:', message.error);
        break;

      case 'enrich-progress':
        setStatus(message.progress);
        break;

      case 'enrich-success':
        onEnrichSuccess(message);
        break;

      case 'enrich-error':
        setStatus(`Ошибка обогащения: ${message.error}`);
        setLoading(false);
        break;

      case 'query-enriched-success':
        onEnrichedQuerySuccess(message);
        break;

      case 'query-enriched-error':
        setStatus(`Ошибка запроса результатов: ${message.error}`);
        setLoading(false);
        console.error('Enriched query error:', message.error);
        break;

      case 'settings-loaded':
        applySavedSettings(message.settings);
        break;

      case 'settings-saved':
        setStatus('Настройки сохранены');
        break;

      case 'logs-response':
        showLogsWindow(message.logs);
        break;

      default:
        console.log('Unknown message:', message);
    }
  });

  // Обработчики кнопок
  document.querySelector('#importBtn').addEventListener('click', handleImport);
  document.querySelector('#analysisBtn').addEventListener('click', () => switchTab('analysis'));
  document.querySelector('#tabMainBtn').addEventListener('click', () => switchTab('main'));
  document.querySelector('#tabAnalysisBtn').addEventListener('click', () => switchTab('analysis'));
  document.querySelector('#tabResultsBtn').addEventListener('click', () => switchTab('results'));
  document.querySelector('#openXlsxBtn').addEventListener('click', openCompaniesXlsx);
  document.querySelector('#saveColumnsConfigBtn').addEventListener('click', saveCompanyColumnsConfig);
  document.querySelector('#startEnrichmentBtn').addEventListener('click', handleStartEnrichment);
  document.querySelector('#refreshEnrichedBtn').addEventListener('click', () => loadEnrichedResults(0));
  document.querySelector('#exportEnrichedBtn').addEventListener('click', handleExportEnriched);
  document.querySelector('#enrichedSearch').addEventListener('input', (event) => {
    enrichedSearchText = event.target.value;
    loadEnrichedResults(0);
  });
  document.querySelector('#clearFiltersBtn').addEventListener('click', clearAllFilters);
  document.querySelector('#logsBtn').addEventListener('click', openLogs);
  document.querySelector('#prevBtn').addEventListener('click', () => handlePageChange(currentPage - 1));
  document.querySelector('#nextBtn').addEventListener('click', () => handlePageChange(currentPage + 1));

  window.electronAPI.sendToDuckdbWorker({ type: 'load-settings' });
});

// ============================================================
// ОБРАБОТЧИКИ СОБЫТИЙ
// ============================================================

function onImportSuccess(message) {
  const diskMsg = message.isDiskBacked ? ' (дисковый режим)' : '';
  setStatus(`Импорт завершён${diskMsg}. Загружено ${message.totalRows} строк, ${message.columns ? message.columns.length : 0} колонок`);
  totalRows = message.totalRows;
  filteredRows = message.totalRows;
  currentPage = 0;

  // Сброс фильтров
  currentFilters = {};
  activeFilterColumns.clear();

  // Метаданные колонок
  allColumnNames = message.columns || [];
  columnMetadataMap = columnMetadata.getAllColumnMetadata(allColumnNames);

  // Строим columnDefs
  const cols = allColumnNames.map((field) => {
    const meta = columnMetadataMap[field];
    let valueFormatter = null;
    let cellStyle = null;

    if (meta.displayType === 'number') {
      valueFormatter = (params) => formatting.formatRussianNumber(params.value);
      cellStyle = { textAlign: 'right' };
    } else if (meta.displayType === 'date') {
      valueFormatter = (params) => formatting.formatRussianDate(params.value);
      cellStyle = { textAlign: 'right' };
    }

    return {
      headerName: columnMetadata.getFullDisplayName(field),
      field,
      sortable: true,
      resizable: true,
      valueFormatter,
      cellStyle,
    };
  });

  // Используем setColumnDefs вместо setGridOption для надёжности
  gridApi.setGridOption('columnDefs', cols);

  updatePageInfo();
  updatePaginationVisibility();
  updateClearFiltersButton();
  document.querySelector('#exportBtn').disabled = false;

  populateInnSelectors();
  loadGridData(0);
}

function onQuerySuccess(message) {
  console.log('Query success! Received data:', message.data.length, 'rows');
  console.log('Total rows:', message.total);

  filteredRows = message.total;
  gridApi.setGridOption('rowData', message.data);
  
  if (message.columns && message.columns.length > 0) {
    const cols = message.columns.map((field) => {
      const meta = columnMetadataMap[field];
      let valueFormatter = null;
      let cellStyle = null;

      if (meta.displayType === 'number') {
        valueFormatter = (params) => formatting.formatRussianNumber(params.value);
        cellStyle = { textAlign: 'right' };
      } else if (meta.displayType === 'date') {
        valueFormatter = (params) => formatting.formatRussianDate(params.value);
        cellStyle = { textAlign: 'right' };
      }

      return {
        headerName: columnMetadata.getFullDisplayName(field),
        field,
        sortable: true,
        resizable: true,
        valueFormatter,
        cellStyle,
      };
    });
    gridApi.setGridOption('columnDefs', cols);
  }

  updatePageInfo();
  updateColumnHeaderHighlight();
  setLoading(false);
}

function setCurrentViewState(view) {
  currentView = view;
  currentFilters = currentFiltersByView[view];
  currentSort = currentSortByView[view];
  activeFilterColumns = activeFilterColumnsByView[view];
  updateColumnHeaderHighlight();
  updateClearFiltersButton();
}

function switchTab(tabName) {
  currentTab = tabName;
  currentPage = 0;
  document.querySelector('#tabMainBtn').classList.toggle('active', tabName === 'main');
  document.querySelector('#tabAnalysisBtn').classList.toggle('active', tabName === 'analysis');
  document.querySelector('#tabResultsBtn').classList.toggle('active', tabName === 'results');
  document.querySelector('#tabMainPanel').classList.toggle('active', tabName === 'main');
  document.querySelector('#tabAnalysisPanel').classList.toggle('active', tabName === 'analysis');
  document.querySelector('#tabResultsPanel').classList.toggle('active', tabName === 'results');

  if (tabName === 'main') {
    setCurrentViewState('csv');
    gridApi.setGridOption('rowData', []);
    loadGridData(0);
  } else if (tabName === 'analysis') {
    setCurrentViewState('companies');
    gridApi.setGridOption('rowData', []);
    if (companiesLoaded) {
      queryCompaniesDb(0);
    } else {
      setStatus('Загрузите базу компаний для анализа данных');
      filteredRows = 0;
      updatePageInfo();
      updatePaginationVisibility();
      setLoading(false);
    }
  } else if (tabName === 'results') {
    setCurrentViewState('enriched');
    gridApi.setGridOption('rowData', []);
    loadEnrichedResults(0);
  }
}

async function openCompaniesXlsx() {
  const filePath = await window.electronAPI.openXlsx();
  if (!filePath) return;

  const modeInput = document.querySelector('input[name="companiesMode"]:checked');
  const mode = modeInput ? modeInput.value : 'append';

  setLoading(true);
  setStatus('Загрузка XLSX...');
  window.electronAPI.sendToDuckdbWorker({
    type: 'import-companies-xlsx',
    filePath,
    mode,
  });
}

function onCompaniesImportSuccess(message) {
  const incomingColumns = Array.isArray(message.columns) ? message.columns : [];
  const savedColumns = Array.isArray(savedSettings.selectedCompanyColumns) ? savedSettings.selectedCompanyColumns : [];
  const savedOrder = Array.isArray(savedSettings.columnOrder) ? savedSettings.columnOrder : [];

  companiesLoaded = true;
  companiesColumns = incomingColumns;
  companiesSelectedColumns = savedColumns.length ? savedColumns.slice() : incomingColumns.slice(0, 5);
  companiesColumnOrder = savedOrder.length ? savedOrder.slice() : companiesColumns.slice();

  setStatus(`База компаний загружена: ${message.totalRows} строк`);
  document.querySelector('#companiesStatus').textContent = `База компаний загружена: ${message.totalRows} строк`;
  populateInnSelectors();
  renderCompaniesColumnList();
  if (currentView === 'companies') {
    queryCompaniesDb(0);
  }
}

function populateInnSelectors() {
  const debtorSelect = document.querySelector('#debtorInnColumn');
  const creditorSelect = document.querySelector('#creditorInnColumn');
  const companySelect = document.querySelector('#companyInnColumn');
  
  if (!debtorSelect || !creditorSelect || !companySelect) {
    console.error('INN selectors not found on page!', { debtorSelect, creditorSelect, companySelect });
    return;
  }

  // Очистка старых слушателей и добавление новых
  const onSelectChange = () => {
    document.querySelector('#startEnrichmentBtn').disabled = !isEnrichmentConfigValid();
  };
  
  debtorSelect.onchange = onSelectChange;
  creditorSelect.onchange = onSelectChange;
  companySelect.onchange = onSelectChange;
  
  debtorSelect.innerHTML = '<option value="">- выберите -</option>';
  creditorSelect.innerHTML = '<option value="">- выберите -</option>';
  companySelect.innerHTML = '<option value="">- выберите -</option>';

  console.log('Populating CSV columns:', allColumnNames);
  allColumnNames.forEach((name) => {
    const option1 = document.createElement('option');
    option1.value = name;
    option1.textContent = name;
    debtorSelect.appendChild(option1);

    const option2 = document.createElement('option');
    option2.value = name;
    option2.textContent = name;
    creditorSelect.appendChild(option2);
  });

  console.log('Populating company columns:', companiesColumns);
  companiesColumns.forEach((name) => {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    companySelect.appendChild(option);
  });

  if (savedSettings.debtorInnColumn) {
    debtorSelect.value = savedSettings.debtorInnColumn;
    console.log(`Set debtor INN to: ${savedSettings.debtorInnColumn}`);
  }
  if (savedSettings.creditorInnColumn) {
    creditorSelect.value = savedSettings.creditorInnColumn;
    console.log(`Set creditor INN to: ${savedSettings.creditorInnColumn}`);
  }
  if (savedSettings.companyInnColumn) {
    companySelect.value = savedSettings.companyInnColumn;
    console.log(`Set company INN to: ${savedSettings.companyInnColumn}`);
  }
  
  // Проверяем валидность конфига после заполнения
  onSelectChange();
}

function renderCompaniesColumnList() {
  const container = document.querySelector('#companyColumnsList');
  container.innerHTML = '';
  const ordered = companiesColumnOrder.length ? companiesColumnOrder : companiesColumns;

  ordered.forEach((columnName, index) => {
    const item = document.createElement('div');
    item.className = 'column-config-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = companiesSelectedColumns.includes(columnName);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        companiesSelectedColumns.push(columnName);
      } else {
        companiesSelectedColumns = companiesSelectedColumns.filter((c) => c !== columnName);
      }
      document.querySelector('#startEnrichmentBtn').disabled = !isEnrichmentConfigValid();
    });

    const label = document.createElement('span');
    label.textContent = columnName;
    label.style.flex = '1';

    const controls = document.createElement('div');
    controls.className = 'column-config-controls';

    const up = document.createElement('button');
    up.textContent = '↑';
    up.type = 'button';
    up.addEventListener('click', () => moveCompanyColumn(index, -1));

    const down = document.createElement('button');
    down.textContent = '↓';
    down.type = 'button';
    down.addEventListener('click', () => moveCompanyColumn(index, 1));

    controls.appendChild(up);
    controls.appendChild(down);
    item.appendChild(checkbox);
    item.appendChild(label);
    item.appendChild(controls);
    container.appendChild(item);
  });
}

function moveCompanyColumn(index, delta) {
  const newIndex = index + delta;
  if (newIndex < 0 || newIndex >= companiesColumnOrder.length) return;
  const newOrder = [...companiesColumnOrder];
  const [moved] = newOrder.splice(index, 1);
  newOrder.splice(newIndex, 0, moved);
  companiesColumnOrder = newOrder;
  renderCompaniesColumnList();
}

function isEnrichmentConfigValid() {
  const debtorInn = document.querySelector('#debtorInnColumn').value;
  const creditorInn = document.querySelector('#creditorInnColumn').value;
  const companyInn = document.querySelector('#companyInnColumn').value;
  return debtorInn && creditorInn && companyInn && companiesSelectedColumns.length > 0;
}

function saveCompanyColumnsConfig() {
  const debtorInn = document.querySelector('#debtorInnColumn').value;
  const creditorInn = document.querySelector('#creditorInnColumn').value;
  const companyInn = document.querySelector('#companyInnColumn').value;

  savedSettings = {
    debtorInnColumn: debtorInn,
    creditorInnColumn: creditorInn,
    companyInnColumn: companyInn,
    selectedCompanyColumns: companiesSelectedColumns.slice(),
    columnOrder: companiesColumnOrder.length ? companiesColumnOrder.slice() : companiesColumns.slice(),
  };

  window.electronAPI.sendToDuckdbWorker({ type: 'save-settings', settings: savedSettings });
}

function handleStartEnrichment() {
  if (!isEnrichmentConfigValid()) {
    setStatus('Выберите ключи и хотя бы один столбец для обогащения');
    return;
  }

  setLoading(true);
  setStatus('Запуск обогащения данных...');

  window.electronAPI.sendToDuckdbWorker({
    type: 'enrich-current-csv',
    params: {
      debtorInnColumn: document.querySelector('#debtorInnColumn').value,
      creditorInnColumn: document.querySelector('#creditorInnColumn').value,
      companyInnColumn: document.querySelector('#companyInnColumn').value,
      selectedCompanyColumns: companiesSelectedColumns.slice(),
    },
  });
}

function onEnrichSuccess(message) {
  setStatus(`Обогащение завершено: ${message.totalRows} строк`);
  document.querySelector('#resultsStatus').textContent = `Обогащение завершено: ${message.totalRows} строк`;
  document.querySelector('#exportEnrichedBtn').disabled = false;
  currentView = 'enriched';
  switchTab('results');
}

function loadEnrichedResults(page = 0) {
  setLoading(true);
  setStatus('Загрузка результатов...');
  gridApi.setGridOption('rowData', []);
  window.electronAPI.sendToDuckdbWorker({
    type: 'query-enriched-results',
    params: {
      limit: pageSize,
      offset: page * pageSize,
      search: enrichedSearchText,
    },
  });
}

function onEnrichedQuerySuccess(message) {
  filteredRows = message.total;
  gridApi.setGridOption('rowData', message.data);
  if (message.columns) {
    const cols = message.columns.map((field) => ({ headerName: field, field, sortable: true, resizable: true }));
    gridApi.setGridOption('columnDefs', cols);
  }
  updatePageInfo();
  updatePaginationVisibility();
  setLoading(false);
}

function handleExportEnriched() {
  setLoading(true);
  setStatus('Подготовка экспорта результатов...');
  window.electronAPI.sendToDuckdbWorker({
    type: 'export-enriched-data',
    params: {
      search: enrichedSearchText,
    },
  });
}

function applySavedSettings(settings) {
  if (!settings) return;
  savedSettings = {
    debtorInnColumn: '',
    creditorInnColumn: '',
    companyInnColumn: '',
    selectedCompanyColumns: [],
    columnOrder: [],
    ...settings,
  };
  companiesSelectedColumns = Array.isArray(savedSettings.selectedCompanyColumns) ? savedSettings.selectedCompanyColumns : [];
  companiesColumnOrder = Array.isArray(savedSettings.columnOrder) ? savedSettings.columnOrder : [];
  if (companiesLoaded) {
    populateInnSelectors();
    renderCompaniesColumnList();
  }
}

// ============================================================
// ЗАГРУЗКА ДАННЫХ
// ============================================================

function loadGridData(page) {
  setLoading(true);
  setStatus('Загрузка данных...');
  gridApi.setGridOption('rowData', []);

  window.electronAPI.sendToDuckdbWorker({
    type: 'query',
    params: {
      limit: pageSize,
      offset: page * pageSize,
      filters: currentFilters,
      sortColumn: currentSort.column,
      sortDirection: currentSort.direction,
    },
  });
}

function handlePageChange(newPage) {
  currentPage = newPage;
  if (currentView === 'csv') {
    loadGridData(newPage);
  } else if (currentView === 'companies') {
    queryCompaniesDb(newPage);
  } else if (currentView === 'enriched') {
    loadEnrichedResults(newPage);
  }
}

function reloadCurrentView(page = 0) {
  if (currentView === 'csv') {
    loadGridData(page);
  } else if (currentView === 'companies') {
    queryCompaniesDb(page);
  } else if (currentView === 'enriched') {
    loadEnrichedResults(page);
  }
}

function queryCompaniesDb(page = 0) {
  setLoading(true);
  setStatus('Загрузка базы компаний...');
  gridApi.setGridOption('rowData', []);
  gridApi.setGridOption('columnDefs', []);
  window.electronAPI.sendToDuckdbWorker({
    type: 'query-companies-db',
    params: {
      limit: pageSize,
      offset: page * pageSize,
      filters: currentFilters,
      sortColumn: currentSort.column,
      sortDirection: currentSort.direction,
    },
  });
}

function onCompaniesQuerySuccess(message) {
  filteredRows = message.total;
  gridApi.setGridOption('rowData', message.data);
  if (message.columns) {
    const cols = message.columns.map((field) => ({ headerName: field, field, sortable: true, resizable: true }));
    gridApi.setGridOption('columnDefs', cols);
  }
  updatePageInfo();
  updatePaginationVisibility();
  setLoading(false);
}

// ============================================================
// ИМПОРТ
// ============================================================

async function handleImport() {
  const filePath = await window.electronAPI.importCsv();
  if (filePath) {
    setLoading(true);
    setStatus('Импорт CSV...');
    window.electronAPI.sendToDuckdbWorker({
      type: 'import-csv',
      filePath,
    });
  }
}

// ============================================================
// ЭКСПОРТ
// ============================================================

function handleExport() {
  if (filteredRows === 0) return;

  setLoading(true);
  setStatus('Подготовка экспорта...');

  window.electronAPI.sendToDuckdbWorker({
    type: 'export-data',
    filters: currentFilters,
    sortColumn: currentSort.column,
    sortDirection: currentSort.direction,
  });
}

function exportToXlsx(data, columns) {
  if (!data || data.length === 0) {
    setStatus('Нет данных для экспорта');
    setLoading(false);
    return;
  }

  setStatus(`Экспорт ${data.length} строк...`);

  // Заголовки с русскими именами, если доступны
  const headers = columns.map((col) => {
    return columnMetadata.getDisplayName ? columnMetadata.getDisplayName(col) : col;
  });
  const rows = data.map((row) => {
    const formattedRow = {};
    columns.forEach((col, index) => {
      let value = row[col];

      // Применяем форматирование, если есть метаданные
      if (columnMetadata.isNumericColumn && columnMetadata.isNumericColumn(col)) {
        value = formatting.formatRussianNumber(value);
      } else if (columnMetadata.isDateColumn && columnMetadata.isDateColumn(col)) {
        value = formatting.formatRussianDate(value);
      }

      formattedRow[headers[index] || col] = value;
    });
    return formattedRow;
  });

  // Создаём workbook
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows, { header: headers });

  // Ширина колонок
  ws['!cols'] = headers.map(() => ({ wch: 20 }));

  XLSX.utils.book_append_sheet(wb, ws, 'Данные');

  // Имя файла с датой
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const filename = `ССП_Экспорт_${dateStr}.xlsx`;

  XLSX.writeFile(wb, filename);

  setStatus(`Экспорт завершён: ${data.length} строк`);
  setLoading(false);
}

// ============================================================
// ДОБАВЛЕНИЕ КНОПОК ФИЛЬТРОВ В ЗАГОЛОВКИ
// ============================================================

/**
 * MutationObserver — отслеживает появление новых заголовков и добавляет кнопки
 */
function setupFilterButtonObserver() {
  const gridDiv = document.querySelector('#grid');
  if (!gridDiv) return;

  // Наблюдаем за изменениями в дереве DOM грида
  const observer = new MutationObserver((mutations) => {
    let headerAdded = false;
    mutations.forEach(m => {
      m.addedNodes.forEach(node => {
        if (node.classList && node.classList.contains('ag-header-cell')) {
          headerAdded = true;
        }
      });
    });
    if (headerAdded) {
      setTimeout(() => addFilterButtons(), 100);
    }
  });

  // Начинаем наблюдение за всем контейнером грида
  observer.observe(gridDiv, {
    childList: true,
    subtree: true,
  });

  // Сохраняем observer для последующего отключения при новом импорте
  window._headerObserver = observer;

  // Первая попытка — сразу добавляем кнопки если заголовки уже есть
  setTimeout(() => addFilterButtons(), 300);
}

function addFilterButtons() {
  // Находим все заголовочные ячейки
  document.querySelectorAll('.ag-header-cell').forEach(cell => {
    // Проверяем, нет ли уже кнопки
    if (cell.querySelector('.filter-toggle-btn')) return;

    const colId = cell.getAttribute('col-id');
    if (!colId) return;

    // Создаём кнопку фильтра
    const btn = document.createElement('span');
    btn.className = 'filter-toggle-btn';
    btn.textContent = '▼';
    btn.title = 'Фильтр';
    btn.style.cssText = 'cursor:pointer;font-size:10px;color:#888;padding:2px 4px;border-radius:3px;user-select:none;flex-shrink:0;margin-right:4px;transition:all 0.15s;';

    btn.onmouseenter = () => {
      // Не меняем фон если кнопка активная (зелёная)
      if (!btn.classList.contains('active')) {
        btn.style.background = '#e0e0e0';
        btn.style.color = '#333';
      }
    };
    btn.onmouseleave = () => {
      // Не сбрасываем стиль если кнопка активная
      if (!btn.classList.contains('active')) {
        btn.style.background = '';
        btn.style.color = '#888';
      }
    };
    btn.onclick = (e) => {
      e.stopPropagation();
      showFilterPopup(colId, btn);
    };

    // Вставляем в начало label (слева)
    const label = cell.querySelector('.ag-header-cell-label');
    if (label) {
      label.style.display = 'flex';
      label.style.alignItems = 'center';
      label.insertBefore(btn, label.firstChild);
    }
  });
}

// ============================================================
// POPUP ФИЛЬТРОВ
// ============================================================

function showFilterPopup(column, clickedElement) {
  // Закрываем существующий popup
  const existing = document.querySelector('.filter-popup');
  if (existing) existing.remove();

  const meta = columnMetadata.getColumnMetadata(column);
  const filterType = meta.filterType;

  // Строим popup
  const popup = document.createElement('div');
  popup.className = 'filter-popup';

  let bodyHtml = '';

  if (filterType === 'text') {
    bodyHtml = buildTextFilterHtml(column, meta);
  } else if (filterType === 'numeric') {
    bodyHtml = buildNumericFilterHtml(column, meta);
  } else if (filterType === 'date-tree') {
    bodyHtml = buildDateTreeFilterHtml(column, meta);
  }

  popup.innerHTML = `
    <div class="filter-popup-header">
      <strong>${meta.displayName}</strong>
      <button class="close-popup">×</button>
    </div>
    ${bodyHtml}
    <div class="filter-popup-footer">
      <button id="applyFilterBtn" class="primary">Применить</button>
      <button id="cancelFilterBtn">Отмена</button>
      <button id="resetFilterBtn" class="danger">Сбросить</button>
    </div>
  `;

  document.body.appendChild(popup);

  // Позиционирование с учётом границ экрана
  requestAnimationFrame(() => {
    const popupRect = popup.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const margin = 10;

    if (clickedElement) {
      const rect = clickedElement.getBoundingClientRect();
      let top = rect.bottom + 5;
      let left = rect.left - 150;

      // Не допускаем выход за правую границу
      if (left + popupRect.width > viewportWidth - margin) {
        left = viewportWidth - popupRect.width - margin;
      }
      // Не допускаем выход за левую границу
      if (left < margin) left = margin;
      // Не допускаем выход за нижнюю границу
      if (top + popupRect.height > viewportHeight - margin) {
        top = viewportHeight - popupRect.height - margin;
      }
      // Не допускаем выход за верхнюю границу
      if (top < margin) top = margin;

      popup.style.top = `${top}px`;
      popup.style.left = `${left}px`;
    } else {
      // Центрируем popup если нет clickedElement
      popup.style.top = '50%';
      popup.style.left = '50%';
      popup.style.transform = 'translate(-50%, -50%)';
    }
  });

  popup.querySelector('.close-popup').addEventListener('click', () => popup.remove());

  // Для числовых фильтров — переключатель режима
  if (filterType === 'numeric') {
    setupNumericModeToggle(popup);
  }

  // Запрос данных
  if (filterType === 'text' || filterType === 'numeric') {
    requestUniqueValues(column);
  } else if (filterType === 'date-tree') {
    requestDateTree(column);
  }

  // Обработчики
  popup.querySelector('#applyFilterBtn').addEventListener('click', () => {
    applyFilter(column, filterType, popup);
    popup.remove();
  });

  popup.querySelector('#cancelFilterBtn').addEventListener('click', () => popup.remove());

  popup.querySelector('#resetFilterBtn').addEventListener('click', () => {
    delete currentFilters[column];
    activeFilterColumns.delete(column);
    updateColumnHeaderHighlight();
    currentPage = 0;
    reloadCurrentView(0);
    popup.remove();
  });

  // Закрытие при клике снаружи
  setTimeout(() => {
    const closeOnOutside = (e) => {
      if (!popup.contains(e.target)) {
        popup.remove();
        document.removeEventListener('click', closeOnOutside);
      }
    };
    document.addEventListener('click', closeOnOutside);
  }, 100);
}

// ============================================================
// ТЕКСТОВЫЙ ФИЛЬТР (HTML)
// ============================================================

function buildTextFilterHtml(column, meta) {
  return `
    <div class="filter-popup-search">
      <input type="text" id="filterSearchInput" placeholder="Поиск значений...">
    </div>
    <div class="filter-popup-values" id="filterValuesContainer">
      <div class="loading">Загрузка значений...</div>
    </div>
    <div class="filter-popup-actions">
      <button id="selectAllBtn">Выбрать всё</button>
      <button id="selectVisibleBtn">Видимые</button>
      <button id="clearAllBtn">Очистить</button>
    </div>
  `;
}

// ============================================================
// ЧИСЛОВОЙ ФИЛЬТР (HTML)
// ============================================================

function buildNumericFilterHtml(column, meta) {
  return `
    <div class="filter-numeric-section">
      <div class="filter-numeric-row">
        <label>Режим:
          <select id="numericMode">
            <option value="between">Между</option>
            <option value="greaterThan">Больше чем</option>
            <option value="lessThan">Меньше чем</option>
            <option value="equals">Равно</option>
            <option value="notEquals">Не равно</option>
            <option value="blank">Пусто</option>
          </select>
        </label>
      </div>
      <div class="filter-numeric-inputs" id="numericInputs">
        <div class="numeric-range-row">
          <input type="text" id="numericMin" placeholder="Мин">
          <span>—</span>
          <input type="text" id="numericMax" placeholder="Макс">
        </div>
        <div class="numeric-single-row" id="numericSingleRow" style="display:none;">
          <input type="text" id="numericValue" placeholder="Значение">
        </div>
      </div>
    </div>
  `;
}

// Обработчик переключения режима числового фильтра (вызывается после рендера popup)
function setupNumericModeToggle(popup) {
  const modeSelect = popup.querySelector('#numericMode');
  const rangeRow = popup.querySelector('.numeric-range-row');
  const singleRow = popup.querySelector('#numericSingleRow');

  if (!modeSelect) return;

  modeSelect.addEventListener('change', () => {
    const mode = modeSelect.value;

    if (mode === 'between') {
      rangeRow.style.display = 'flex';
      singleRow.style.display = 'none';
    } else if (mode === 'blank') {
      rangeRow.style.display = 'none';
      singleRow.style.display = 'none';
    } else {
      rangeRow.style.display = 'none';
      singleRow.style.display = 'block';
    }
  });
}

// ============================================================
// ДЕРЕВО ДАТ (HTML)
// ============================================================

function buildDateTreeFilterHtml(column, meta) {
  currentDateTreeColumn = column;
  dateTreeSelectedKeys = new Set();

  // Восстановить выбранные из текущего фильтра
  if (currentFilters[column] && currentFilters[column].type === 'date-tree') {
    currentFilters[column].selectedNodes.forEach(k => dateTreeSelectedKeys.add(k));
  }

  return `
    <div class="filter-popup-search">
      <input type="text" id="dateTreeSearchInput" placeholder="Поиск дат...">
    </div>
    <div class="filter-date-tree" id="dateTreeContainer">
      <div class="loading">Загрузка дат...</div>
    </div>
    <div class="filter-popup-actions">
      <button id="selectAllDates">Выбрать всё</button>
      <button id="clearAllDates">Очистить</button>
    </div>
  `;
}

// ============================================================
// ЗАПРОС УНИКАЛЬНЫХ ЗНАЧЕНИЙ
// ============================================================

function requestUniqueValues(column) {
  // Запрашиваем БОЛЬШЕ значений для корректной работы "выбрать всё"
  window.electronAPI.sendToDuckdbWorker({
    type: 'get-unique-values',
    column,
    limit: 5000,  // Увеличиваем лимит
    currentFilters,
  });
}

function onUniqueValuesSuccess(message) {
  if (window._filterPopupCallback) {
    window._filterPopupCallback(message);
  }
}

function renderUniqueValues(values, popup, column) {
  const container = popup.querySelector('#filterValuesContainer');
  if (!container) return;

  if (!values || values.length === 0) {
    container.innerHTML = '<div class="no-values">Нет данных</div>';
    return;
  }

  const isDate = columnMetadata.isDateColumn(column);
  const existingFilter = currentFilters[column];

  let html = '<div class="filter-value-list">';
  values.forEach((item) => {
    let displayValue = String(item.value);
    let rawValue = String(item.value);

    if (isDate) {
      displayValue = formatting.formatRussianDate(item.value);
    } else if (displayValue.length > 60) {
      displayValue = displayValue.substring(0, 60) + '...';
    }

    const escapedValue = rawValue.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const isChecked = existingFilter &&
      existingFilter.type === 'in' &&
      existingFilter.values.includes(rawValue);

    html += `
      <label class="filter-value-item">
        <input type="checkbox" value="${escapedValue}" ${isChecked ? 'checked' : ''}>
        <span class="value-text">${displayValue}</span>
        <span class="value-count">(${formatting.formatRussianInteger(item.count)})</span>
      </label>
    `;
  });
  html += '</div>';

  container.innerHTML = html;

  // Поиск
  const searchInput = popup.querySelector('#filterSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      const search = e.target.value.toLowerCase();
      container.querySelectorAll('.filter-value-item').forEach((item) => {
        const text = item.querySelector('.value-text').textContent.toLowerCase();
        item.style.display = text.includes(search) ? 'flex' : 'none';
      });
    });
  }

  // Выбрать всё — чекать только ВИДИМЫЕ (после поиска)
  popup.querySelector('#selectAllBtn')?.addEventListener('click', () => {
    container.querySelectorAll('.filter-value-item').forEach((item) => {
      if (item.style.display !== 'none') {
        item.querySelector('input').checked = true;
      }
    });
  });

  // Выбрать видимые — чекать только видимые
  popup.querySelector('#selectVisibleBtn')?.addEventListener('click', () => {
    container.querySelectorAll('.filter-value-item').forEach((item) => {
      if (item.style.display !== 'none') {
        item.querySelector('input').checked = true;
      }
    });
  });

  popup.querySelector('#clearAllBtn')?.addEventListener('click', () => {
    container.querySelectorAll('input[type="checkbox"]').forEach((cb) => cb.checked = false);
  });
}

// ============================================================
// ЗАПРОС ДЕРЕВА ДАТ
// ============================================================

function requestDateTree(column) {
  window.electronAPI.sendToDuckdbWorker({
    type: 'get-date-tree',
    column,
    currentFilters,
  });
}

function onDateTreeSuccess(message) {
  const tree = formatting.buildDateTree(message.treeData);
  currentDateTree = tree;

  if (window._filterPopupCallback) {
    window._filterPopupCallback({ tree, treeData: message.treeData });
  }
}

function renderDateTree(tree, popup, column) {
  const container = popup.querySelector('#dateTreeContainer');
  if (!container) return;

  const nodes = formatting.dateTreeToNodes(tree, dateTreeSelectedKeys);

  // По умолчанию раскрываем первый год
  if (nodes.length > 0 && dateTreeExpandedKeys.size === 0) {
    dateTreeExpandedKeys.add(nodes[0].key);
  }

  currentDateTree = tree;
  renderDateTreeNodes(nodes, container);

  // Поиск по дереву
  const searchInput = popup.querySelector('#dateTreeSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      const search = e.target.value.toLowerCase();
      container.querySelectorAll('.date-tree-node').forEach((node) => {
        const text = node.querySelector('.date-tree-label').textContent.toLowerCase();
        node.style.display = text.includes(search) ? 'flex' : 'none';
      });
    });
  }

  // Выделить всё
  popup.querySelector('#selectAllDates')?.addEventListener('click', () => {
    collectAllKeys(nodes).forEach(k => dateTreeSelectedKeys.add(k));
    renderDateTreeNodes(nodes, container);
  });

  popup.querySelector('#clearAllDates')?.addEventListener('click', () => {
    dateTreeSelectedKeys.clear();
    renderDateTreeNodes(nodes, container);
  });
}

function renderDateTreeNodes(nodes, container, parentNode) {
  let html = '<div class="date-tree-list">';

  nodes.forEach(node => {
    const indent = node.level === 'year' ? 0 : node.level === 'month' ? 16 : 32;
    const isExpanded = dateTreeExpandedKeys.has(node.key);
    const hasChildren = node.children && node.children.length > 0;
    const checked = dateTreeSelectedKeys.has(node.key);
    const indeterminate = node.indeterminate;

    // Стрелка раскрытия
    const arrowIcon = hasChildren ? (isExpanded ? '▾' : '▸') : '  ';
    const icon = node.level === 'year' ? '📅' : node.level === 'month' ? '📆' : '📄';

    html += `
      <div class="date-tree-node" data-key="${node.key}" data-level="${node.level}" style="padding-left:${indent}px;">
        <span class="date-tree-toggle" style="cursor:pointer;min-width:14px;text-align:center;user-select:none;font-size:12px;">${arrowIcon}</span>
        <input type="checkbox" ${checked ? 'checked' : ''}>
        <span class="date-tree-icon">${icon}</span>
        <span class="date-tree-label">${node.label}</span>
      </div>
    `;

    // Раскрываем дочерние узлы
    if (hasChildren && isExpanded) {
      html += '<div class="date-tree-children">';
      node.children.forEach(child => {
        const childIndent = indent + 16;
        const childExpanded = dateTreeExpandedKeys.has(child.key);
        const childHasChildren = child.children && child.children.length > 0;
        const childChecked = dateTreeSelectedKeys.has(child.key);
        const childIndeterminate = child.indeterminate;
        const childArrow = childHasChildren ? (childExpanded ? '▾' : '▸') : '  ';
        const childIcon = child.level === 'month' ? '📆' : '📄';

        html += `
          <div class="date-tree-node" data-key="${child.key}" data-level="${child.level}" style="padding-left:${childIndent}px;">
            <span class="date-tree-toggle" style="cursor:pointer;min-width:14px;text-align:center;user-select:none;font-size:12px;">${childArrow}</span>
            <input type="checkbox" ${childChecked ? 'checked' : ''}>
            <span class="date-tree-icon">${childIcon}</span>
            <span class="date-tree-label">${child.label}</span>
          </div>
        `;

        // Раскрываем grandchildren
        if (childHasChildren && childExpanded) {
          html += '<div class="date-tree-children">';
          child.children.forEach(gc => {
            const gcIndent = childIndent + 16;
            const gcChecked = dateTreeSelectedKeys.has(gc.key);
            const gcIcon = '📄';

            html += `
              <div class="date-tree-node" data-key="${gc.key}" data-level="${gc.level}" style="padding-left:${gcIndent}px;">
                <span class="date-tree-toggle" style="min-width:14px;"></span>
                <input type="checkbox" ${gcChecked ? 'checked' : ''}>
                <span class="date-tree-icon">${gcIcon}</span>
                <span class="date-tree-label">${gc.label}</span>
              </div>
            `;
          });
          html += '</div>';
        }
      });
      html += '</div>';
    }
  });

  html += '</div>';
  container.innerHTML = html;

  // Обработчики кликов
  container.querySelectorAll('.date-tree-node').forEach(nodeEl => {
    const key = nodeEl.dataset.key;
    const checkbox = nodeEl.querySelector('input');
    const toggle = nodeEl.querySelector('.date-tree-toggle');

    checkbox.addEventListener('change', () => {
      formatting.toggleTreeNode(key, nodes, dateTreeSelectedKeys);
      // Перерисовываем
      renderDateTreeNodes(nodes, container);
    });

    if (toggle) {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        if (dateTreeExpandedKeys.has(key)) {
          dateTreeExpandedKeys.delete(key);
        } else {
          dateTreeExpandedKeys.add(key);
        }
        renderDateTreeNodes(nodes, container);
      });
    }

    // Клик по строке — тоггл чекбокса
    nodeEl.addEventListener('click', (e) => {
      if (e.target !== checkbox && e.target !== toggle) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event('change'));
      }
    });
  });
}

function collectAllKeys(nodes) {
  const keys = new Set();
  nodes.forEach(node => {
    keys.add(node.key);
    if (node.children) {
      collectAllKeys(node.children).forEach(k => keys.add(k));
    }
  });
  return keys;
}

// ============================================================
// ПРИМЕНЕНИЕ ФИЛЬТРА
// ============================================================

function applyFilter(column, filterType, popup) {
  console.log('applyFilter called:', column, filterType);
  if (filterType === 'text') {
    applyTextFilter(column, popup);
  } else if (filterType === 'numeric') {
    applyNumericFilter(column, popup);
  } else if (filterType === 'date-tree') {
    applyDateTreeFilter(column, popup);
  }

  updateColumnHeaderHighlight();
  currentPage = 0;
  reloadCurrentView(0);
}

function applyTextFilter(column, popup) {
  const checkboxes = popup.querySelectorAll('#filterValuesContainer input[type="checkbox"]');
  const allValues = Array.from(checkboxes).map(cb => cb.value);
  const checkedValues = Array.from(checkboxes).filter(cb => cb.checked).map(cb => cb.value);

  // Проверяем, есть ли текст в поиске
  const searchInput = popup.querySelector('#filterSearchInput');
  const searchText = searchInput ? searchInput.value.trim() : '';

  console.log('=== applyTextFilter ===');
  console.log('  column:', column);
  console.log('  searchText:', searchText);
  console.log('  allValues.length:', allValues.length);
  console.log('  checkedValues.length:', checkedValues.length);

  // Если есть текст в поиске и нет выбранных чекбоксов — применяем ILIKE фильтр
  if (searchText && checkedValues.length === 0) {
    currentFilters[column] = {
      type: 'text',
      mode: 'contains',
      values: [searchText],
    };
    activeFilterColumns.add(column);
    console.log('  → Applying ILIKE filter:', searchText);
  } else if (checkedValues.length === 0 && !searchText) {
    // Ничего не выбрано и нет поиска — сброс фильтра
    delete currentFilters[column];
    activeFilterColumns.delete(column);
    console.log('  → Clearing filter (nothing selected)');
  } else if (checkedValues.length >= allValues.length && !searchText) {
    // Всё выбрано (и нет поиска) — сброс фильтра
    delete currentFilters[column];
    activeFilterColumns.delete(column);
    console.log('  → Clearing filter (all selected)');
  } else {
    currentFilters[column] = {
      type: 'text',
      mode: 'in',
      values: checkedValues,
    };
    activeFilterColumns.add(column);
    console.log('  → Applying IN filter:', checkedValues);
  }
}

function applyNumericFilter(column, popup) {
  const mode = popup.querySelector('#numericMode').value;
  let filter = null;

  if (mode === 'blank') {
    filter = { type: 'numeric', mode: 'blank' };
  } else if (mode === 'between') {
    const minStr = popup.querySelector('#numericMin').value.trim();
    const maxStr = popup.querySelector('#numericMax').value.trim();
    const min = formatting.parseRussianNumber(minStr);
    const max = formatting.parseRussianNumber(maxStr);

    if (min !== null && max !== null) {
      filter = { type: 'numeric', mode: 'between', min, max };
    }
  } else if (mode === 'equals' || mode === 'notEquals') {
    const valStr = popup.querySelector('#numericValue').value.trim();
    const value = formatting.parseRussianNumber(valStr);

    if (value !== null) {
      filter = { type: 'numeric', mode, value };
    }
  } else {
    // greaterThan, lessThan
    const valStr = popup.querySelector('#numericValue').value.trim();
    const value = formatting.parseRussianNumber(valStr);

    if (value !== null) {
      filter = { type: 'numeric', mode, value };
    }
  }

  if (filter) {
    currentFilters[column] = filter;
    activeFilterColumns.add(column);
  } else {
    delete currentFilters[column];
    activeFilterColumns.delete(column);
  }
}

function applyDateTreeFilter(column, popup) {
  if (dateTreeSelectedKeys.size === 0) {
    delete currentFilters[column];
    activeFilterColumns.delete(column);
  } else {
    currentFilters[column] = {
      type: 'date-tree',
      selectedNodes: Array.from(dateTreeSelectedKeys),
    };
    activeFilterColumns.add(column);
  }
}

// ============================================================
// ОЧИСТКА ФИЛЬТРОВ
// ============================================================

function clearAllFilters() {
  Object.keys(currentFilters).forEach((key) => delete currentFilters[key]);
  activeFilterColumns.clear();
  currentPage = 0;
  updateColumnHeaderHighlight();
  updateClearFiltersButton();
  reloadCurrentView(0);
}

// ============================================================
// ОБНОВЛЕНИЕ UI
// ============================================================

function updateColumnHeaderHighlight() {
  // Обновляем индикаторы активных фильтров на кнопках
  document.querySelectorAll('.filter-toggle-btn').forEach(btn => {
    const headerCell = btn.closest('.ag-header-cell');
    if (!headerCell) return;
    const colId = headerCell.getAttribute('col-id');
    if (activeFilterColumns.has(colId)) {
      btn.classList.add('active');
      // Принудительно задаём зелёный стиль
      btn.style.background = '#4CAF50';
      btn.style.color = '#fff';
    } else {
      btn.classList.remove('active');
      btn.style.background = '';
      btn.style.color = '#888';
    }
  });
  updateClearFiltersButton();
}

function updateClearFiltersButton() {
  const btn = document.querySelector('#clearFiltersBtn');
  if (btn) {
    btn.disabled = activeFilterColumns.size === 0;
    btn.title = activeFilterColumns.size > 0
      ? `Активных фильтров: ${activeFilterColumns.size}`
      : 'Нет активных фильтров';
  }
}

function updatePageInfo() {
  const totalPages = Math.ceil(filteredRows / pageSize);
  document.querySelector('#pageInfo').textContent = filteredRows > 0
    ? `Страница ${currentPage + 1} из ${totalPages} (отфильтровано: ${filteredRows} из ${totalRows})`
    : '';
}

function updatePaginationVisibility() {
  document.querySelector('#pagination').style.display = filteredRows > 0 ? 'flex' : 'none';
}

function setStatus(text) {
  document.querySelector('#status').textContent = text;
}

function setLoading(loading) {
  document.querySelector('#importBtn').disabled = loading;
  document.querySelector('#prevBtn').disabled = loading || currentPage === 0;
  document.querySelector('#nextBtn').disabled = loading || (currentPage + 1) * pageSize >= filteredRows;
}

// ============================================================
// CALLBACK для popup
// ============================================================

window._filterPopupCallback = (message) => {
  if (message.error) {
    const popup = document.querySelector('.filter-popup');
    if (popup) {
      const container = popup.querySelector('#filterValuesContainer') ||
                         popup.querySelector('#dateTreeContainer');
      if (container) {
        container.innerHTML = `<div class="error">Ошибка: ${message.error}</div>`;
      }
    }
    return;
  }

  const popup = document.querySelector('.filter-popup');
  if (!popup) return;

  if (message.values) {
    renderUniqueValues(message.values, popup, message.column);
  } else if (message.tree) {
    renderDateTree(message.tree, popup, message.column);
  }
};

// ============================================================
// ЛОГИРОВАНИЕ
// ============================================================

function openLogs() {
  window.electronAPI.sendToDuckdbWorker({ type: 'get-logs' });
}

function showLogsWindow(logs) {
  const existing = document.querySelector('.logs-window');
  if (existing) existing.remove();

  const div = document.createElement('div');
  div.className = 'logs-window';

  // Сортируем логи: новые сверху
  const sortedLogs = logs.slice().reverse();

  div.innerHTML = `
    <div class="logs-header">
      <strong>Системный журнал</strong>
      <div class="logs-controls">
        <select id="logLevelFilter">
          <option value="ALL">Все уровни</option>
          <option value="ERROR">Только ошибки</option>
          <option value="WARN">Предупреждения +</option>
          <option value="INFO">Инфо +</option>
          <option value="DEBUG">Все (DEBUG)</option>
        </select>
        <span class="log-count" id="logCount">Всего: ${sortedLogs.length}</span>
      </div>
      <button class="logs-close">×</button>
    </div>
    <div class="logs-body" id="logsBody">
      ${sortedLogs.map(log => {
        const levelColor = {
          'DEBUG': '#888',
          'INFO': '#4CAF50',
          'WARN': '#FF9800',
          'ERROR': '#f44336',
        }[log.level] || '#888';

        return `<div class="log-entry" data-level="${log.level}">
          <span class="log-time">${log.timestamp.substring(11, 19)}</span>
          <span class="log-level" style="color:${levelColor}">[${log.level}]</span>
          <span class="log-source">[${log.source}]</span>
          <span class="log-message">${escapeHtml(log.message)}</span>
        </div>`;
      }).join('')}
    </div>
  `;

  document.body.appendChild(div);

  // Фильтрация по уровню
  div.querySelector('#logLevelFilter').addEventListener('change', (e) => {
    const level = e.target.value;
    let visibleCount = 0;

    div.querySelectorAll('.log-entry').forEach(entry => {
      const entryLevel = entry.dataset.level;
      let show = false;

      if (level === 'ALL') show = true;
      else if (level === 'ERROR') show = entryLevel === 'ERROR';
      else if (level === 'WARN') show = entryLevel === 'ERROR' || entryLevel === 'WARN';
      else if (level === 'INFO') show = ['ERROR', 'WARN', 'INFO'].includes(entryLevel);
      else if (level === 'DEBUG') show = true;

      entry.style.display = show ? 'flex' : 'none';
      if (show) visibleCount++;
    });

    div.querySelector('#logCount').textContent = `Показано: ${visibleCount} из ${sortedLogs.length}`;
  });

  div.querySelector('.logs-close').addEventListener('click', () => div.remove());

  // Закрытие при клике снаружи
  setTimeout(() => {
    const closeOnOutside = (e) => {
      if (!div.contains(e.target)) {
        div.remove();
        document.removeEventListener('click', closeOnOutside);
      }
    };
    document.addEventListener('click', closeOnOutside);
  }, 100);
}

// Утилита для экранирования HTML
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
