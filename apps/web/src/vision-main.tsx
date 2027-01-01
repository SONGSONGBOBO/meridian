import '@fontsource-variable/inter';
import './index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { StandaloneApp } from './vision-standalone/StandaloneApp';
import { applyInitialStandaloneTheme } from './vision-standalone/theme';

document.title = 'Meridian Vision';
const description = document.querySelector('meta[name="description"]');
if (description) {
  description.setAttribute('content', 'Meridian Vision 本机视觉标注、训练与识别工作台。');
}
applyInitialStandaloneTheme();

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <StandaloneApp />
    </StrictMode>,
  );
}
