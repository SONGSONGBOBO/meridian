import '@fontsource-variable/inter';
import './index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { queryClient } from './lib/queryClient';
import { initRuntime } from './lib/runtime';
import { applyInitialTheme } from './hooks/useTheme';

applyInitialTheme();

initRuntime()
  .then(() => {
    const container = document.getElementById('root');
    if (!container) return;
    createRoot(container).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </StrictMode>,
    );
  })
  .catch((error: unknown) => {
    const container = document.getElementById('root');
    if (container) {
      if (error instanceof Error && error.message === 'pairing_expired') {
        container.textContent = '配对码已使用或过期，请在主机上重新生成二维码后扫码。';
        return;
      }
      container.innerHTML =
        '<div style="min-height:100vh;display:grid;place-items:center;padding:24px;font-family:system-ui;color:#15181d;text-align:center"><div><h2 style="margin:0 0 8px;font-size:16px">Meridian 无法启动</h2><p style="margin:0;color:#5f6773;font-size:13px">请刷新页面重试，或重新打开桌面应用。</p></div></div>';
    }
    console.error(error);
  });
