// Separate entry point, intentionally no runtime login, APIs or workspace boot.
import '../../index.css';
import './shelf.css';
import { createRoot } from 'react-dom/client';
import { HashRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { applyInitialTheme } from '../../hooks/useTheme';
import { queryClient } from '../../lib/queryClient';
import { DeviceLibrary } from './DeviceLibrary';
import ReaderPage from './ReaderPage';
applyInitialTheme();
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <HashRouter>
      <Routes>
        <Route path="/books/:id" element={<ReaderPage offline />} />
        <Route
          path="*"
          element={
            <main className="offline-shelf">
              <DeviceLibrary offline />
            </main>
          }
        />
      </Routes>
      <Toaster position="top-center" />
    </HashRouter>
  </QueryClientProvider>,
);
