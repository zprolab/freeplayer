import ReactDOM from 'react-dom/client';
import App from '@/App';
import EqWindow from '@/features/playback/ui/EqWindow';
import ErrorBoundary from '@/shell/ErrorBoundary';
import OnboardingPage from '@/features/onboarding/ui/OnboardingPage';
import { PlayerProvider } from '@/shell/PlayerProvider';
import './styles/index.css';
import * as client from '@/core/client';

const root = ReactDOM.createRoot(document.getElementById('root')!);
const view = new URLSearchParams(window.location.search).get('view');

if (view === 'eq') {
  root.render(<ErrorBoundary><EqWindow /></ErrorBoundary>);
} else if (view === 'onboarding') {
  root.render(<ErrorBoundary><OnboardingPage onDone={() => client.shell.finishOnboarding()} /></ErrorBoundary>);
} else {
  root.render(
    <ErrorBoundary>
      <PlayerProvider>
        <App />
      </PlayerProvider>
    </ErrorBoundary>
  );
}
