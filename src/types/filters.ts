// ============================================================
// Типы и интерфейсы для системы фильтрации SSP Collector
// ============================================================

// --- Типы фильтров ---
export type FilterType = 'text' | 'numeric' | 'date' | 'date-tree';

// --- Режимы текстовых фильтров ---
export type TextFilterMode =
  | 'contains'
  | 'notContains'
  | 'equals'
  | 'notEquals'
  | 'startsWith'
  | 'endsWith'
  | 'in'
  | 'blank'
  | 'notBlank';

// --- Режимы числовых фильтров ---
export type NumericFilterMode =
  | 'equals'
  | 'notEquals'
  | 'between'
  | 'greaterThan'
  | 'lessThan'
  | 'greaterThanOrEqual'
  | 'lessThanOrEqual'
  | 'blank';

// --- Режимы фильтров дат ---
export type DateFilterMode =
  | 'specific'
  | 'between'
  | 'before'
  | 'after'
  | 'blank';

// --- Текстовый фильтр ---
export interface TextFilter {
  type: 'text';
  mode: TextFilterMode;
  values: string[];
  includeBlank?: boolean;
}

// --- Числовой фильтр ---
export interface NumericFilter {
  type: 'numeric';
  mode: NumericFilterMode;
  value?: number;
  min?: number;
  max?: number;
  includeBlank?: boolean;
}

// --- Фильтр дат ---
export interface DateFilter {
  type: 'date';
  mode: DateFilterMode;
  dates?: string[];       // для 'specific': ["2024-03-15", "2024-03-20"]
  startDate?: string;     // для 'between'
  endDate?: string;
  includeBlank?: boolean;
}

// --- Фильтр дерева дат ---
export interface DateTreeFilter {
  type: 'date-tree';
  selectedNodes: string[]; // ["2024", "2024-03", "2024-03-15"]
  includeBlank?: boolean;
}

// --- Объединённый тип фильтра колонки ---
export type ColumnFilter = TextFilter | NumericFilter | DateFilter | DateTreeFilter;

// --- Состояние всех фильтров ---
export interface FilterState {
  [columnName: string]: ColumnFilter;
}

// --- Метаданные колонки ---
export interface ColumnMetadata {
  displayName: string;       // Русское название для отображения
  dbType: string;            // Тип в DuckDB: 'VARCHAR', 'DOUBLE', 'DATE', etc.
  displayType: 'text' | 'number' | 'date';  // Как отображать
  filterType: 'text' | 'numeric' | 'date-tree';  // Тип фильтра
  format?: string;           // Локаль: "ru-RU" или формат даты "dd.MM.yyyy"
  originalName: string;      // Оригинальное имя из CSV
}

// --- Параметры запроса к гриду ---
export interface QueryParams {
  limit: number;
  offset: number;
  filters?: FilterState;
  sortColumn?: string;
  sortDirection?: 'ASC' | 'DESC';
}

// --- Параметры экспорта ---
export interface ExportParams {
  filters?: FilterState;
  sortColumn?: string;
  sortDirection?: 'ASC' | 'DESC';
}

// --- Результат импорта CSV ---
export interface ImportResult {
  success: boolean;
  totalRows?: number;
  columns?: string[];
  isDiskBacked?: boolean;
  errors?: string[];
  warnings?: string[];
}

// --- Элемент дерева дат ---
export interface DateTreeNode {
  key: string;           // "2024", "2024-03", "2024-03-15"
  label: string;         // "2024", "Март", "15.03.2024"
  count: number;
  children?: DateTreeNode[];
  level: 'year' | 'month' | 'date';
}

// --- Уникальное значение для фильтра ---
export interface UniqueValue {
  value: string;
  count: number;
}

// --- Сообщение от Worker ---
export interface WorkerMessage {
  type: string;
  [key: string]: any;
}

// --- Настройки приложения ---
export interface AppSettings {
  lastImportPath?: string;
  lastExportPath?: string;
  pageSize?: number;
  dateFormat?: string;
  numberFormat?: string;
  columnPresets?: Record<string, ColumnMetadata[]>;
}
