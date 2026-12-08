import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { installSideColumnDetection } from './utils/duoSideColumn';

// Must run before React mounts so first paint already carries Duo side-column classes
installSideColumnDetection();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
