import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Tooltip } from 'radix-ui';
import '@fontsource-variable/inter';
import '@fontsource/dm-mono/400.css';
import '@fontsource/dm-mono/500.css';
import '@fontsource/michroma';
import './styles.css';
import './lib/theme';
import { App } from './App';
import { boot } from './lib/store';

void boot();

// The name and the headings are set in Michroma. Wait for it, briefly, before the first paint, so the title card
// never shows the name in a stand-in face and then swaps. If the face is slow or missing, the app starts anyway.
const mount = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Tooltip.Provider delayDuration={450} skipDelayDuration={250}>
        <App />
      </Tooltip.Provider>
    </StrictMode>,
  );
const face = document.fonts?.load ? document.fonts.load('400 1em "Michroma"', 'HOLON') : Promise.resolve();
void Promise.race([face, new Promise((resolve) => window.setTimeout(resolve, 1500))]).then(mount, mount);
