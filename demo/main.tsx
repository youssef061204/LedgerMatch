import { createRoot } from 'react-dom/client';
import '../src/app/globals.css';
import './demo.css';
import LedgerApp from '../src/components/ledger-app';
import EvaluationDashboard from '../src/components/evaluation-dashboard';
import { install, start } from './api';

const root=createRoot(document.getElementById('root')!);
if(location.pathname.startsWith('/evaluation')) {
  document.title='LedgerMatch | Model evaluation';
  void fetch('/evaluation/latest.json').then(r=>r.json()).then(report=>root.render(<EvaluationDashboard report={report}/>));
} else {
  install();void start();
  root.render(<LedgerApp/>);
}
