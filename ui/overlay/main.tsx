import { render } from 'preact';
import '@shared/theme.css';
import './overlay.css';
import { OverlayApp } from './OverlayApp';

const root = document.getElementById('root');
if (root) render(<OverlayApp />, root);
