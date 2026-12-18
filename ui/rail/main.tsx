import { render } from 'preact';
import '@shared/theme.css';
import './rail.css';
import { RailApp } from './RailApp';

const root = document.getElementById('root');
if (root) render(<RailApp />, root);
