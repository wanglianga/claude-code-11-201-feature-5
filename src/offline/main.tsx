import { createRoot } from 'react-dom/client';
import OfflineWorkbench from './Workbench';
import './workbench.css';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('#root 挂载点缺失');
createRoot(rootEl).render(<OfflineWorkbench />);
