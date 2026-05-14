import React, { useState, useCallback, useEffect } from 'react';
import { AgGridReact } from 'ag-grid-react';
import { ColDef, GridReadyEvent } from 'ag-grid-community';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-alpine.css';

declare global {
  interface Window {
    electronAPI: {
      sendToDuckdbWorker: (message: any) => void;
      onDuckdbWorkerMessage: (callback: (event: any, ...args: any[]) => void) => void;
    };
  }
}

export const App: React.FC = () => {
  const [rowData, setRowData] = useState<any[]>([]);
  const [columnDefs, setColumnDefs] = useState<ColDef[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [status, setStatus] = useState('Готово к работе');
  const [currentPage, setCurrentPage] = useState(0);
  const pageSize = 1000;

  useEffect(() => {
    window.electronAPI.onDuckdbWorkerMessage((_event: any, message: any) => {
      console.log('Renderer received:', message.type);

      switch (message.type) {
        case 'import-success':
          setStatus(`Импорт завершён. Загружено ${message.totalRows} строк, ${message.columns.length} колонок`);
          setTotalRows(message.totalRows);
          loadGridData(0);
          break;

        case 'import-error':
          setStatus(`Ошибка импорта: ${message.error}`);
          setIsLoading(false);
          break;

        case 'query-success':
          setRowData(message.data);
          setTotalRows(message.total);
          setIsLoading(false);
          break;

        case 'query-error':
          setStatus(`Ошибка запроса: ${message.error}`);
          setIsLoading(false);
          break;

        default:
          console.log('Unknown message:', message);
      }
    });
  }, []);

  const loadGridData = useCallback((page: number) => {
    setIsLoading(true);
    setStatus('Загрузка данных...');
    window.electronAPI.sendToDuckdbWorker({
      type: 'query',
      params: {
        limit: pageSize,
        offset: page * pageSize,
      },
    });
  }, []);

  const handleImport = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv';
    input.onchange = (e: any) => {
      const file = e.target.files?.[0];
      if (file) {
        setIsLoading(true);
        setStatus('Импорт CSV...');
        window.electronAPI.sendToDuckdbWorker({
          type: 'import-csv',
          filePath: file.path,
        });
      }
    };
    input.click();
  }, []);

  const handleGridReady = useCallback((params: GridReadyEvent) => {
    console.log('Grid is ready');
  }, []);

  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage);
    loadGridData(newPage);
  }, [loadGridData]);

  return (
    <div style={{ padding: '20px', height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <h1>ССП Коллектор</h1>
      <div style={{ marginBottom: '10px', display: 'flex', gap: '10px', alignItems: 'center' }}>
        <button onClick={handleImport} disabled={isLoading}>
          Импорт CSV
        </button>
        <span>{status}</span>
        {totalRows > 0 && (
          <span>
            Страница {currentPage + 1} из {Math.ceil(totalRows / pageSize)} (всего {totalRows} записей)
          </span>
        )}
      </div>
      {totalRows > 0 && (
        <div style={{ marginBottom: '10px', display: 'flex', gap: '5px' }}>
          <button
            onClick={() => handlePageChange(currentPage - 1)}
            disabled={currentPage === 0 || isLoading}
          >
            Назад
          </button>
          <button
            onClick={() => handlePageChange(currentPage + 1)}
            disabled={(currentPage + 1) * pageSize >= totalRows || isLoading}
          >
            Вперёд
          </button>
        </div>
      )}
      <div className="ag-theme-alpine" style={{ flex: 1, width: '100%' }}>
        <AgGridReact
          rowData={rowData}
          columnDefs={columnDefs.length > 0 ? columnDefs : generateColumnsFromData(rowData)}
          onGridReady={handleGridReady}
          pagination={false}
          domLayout='normal'
          animateRows={true}
          enableCellTextSelection={true}
        />
      </div>
    </div>
  );
};

function generateColumnsFromData(data: any[]): ColDef[] {
  if (data.length === 0) return [];
  const firstRow = data[0];
  return Object.keys(firstRow).map((field) => ({
    headerName: field,
    field,
    filter: true,
    sortable: true,
    resizable: true,
  }));
}
