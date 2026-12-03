import { render } from 'solid-js/web';
import App from './App';
import { AppBoundary } from './crash';
import './styles.css';

render(() => <AppBoundary><App /></AppBoundary>, document.getElementById('root')!);
