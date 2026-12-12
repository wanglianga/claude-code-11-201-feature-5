import { createRoot } from 'react-dom/client';
import { installRehearsalApi } from './engine';
import App from './App';
import './style.css';

installRehearsalApi();

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('#root 挂载点缺失');
createRoot(rootEl).render(<App />);
