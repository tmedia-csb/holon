import { useAppState, load } from './lib/store';
import { useRoute } from './lib/router';
import { ConfirmHost, Logo, Toaster } from './ui/kit';
import { Login, Welcome } from './features/auth';
import { Shell } from './features/shell';

export function App() {
  const state = useAppState();
  const route = useRoute();

  let body;
  if (route.parts[0] === 'welcome' && state.phase !== 'ready') body = <Welcome />;
  else if (state.phase === 'boot') body = <Splash />;
  else if (state.phase === 'error') body = <Failure message={state.error ?? 'Something went wrong.'} />;
  else if (state.phase === 'signed_out' || !state.data) body = <Login />;
  else body = <Shell />;

  return (
    <>
      {body}
      <Toaster />
      <ConfirmHost />
    </>
  );
}

function Splash() {
  return (
    <div className="flex h-full items-center justify-center">
      <Logo size={34} className="animate-[pulse-soft_1.4s_ease-in-out_infinite]" />
    </div>
  );
}

function Failure({ message }: { message: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <Logo size={30} />
      <div className="display mt-2 text-[15px]">That did not load.</div>
      <p className="max-w-[360px] text-[13.5px] text-ink-2">{message}</p>
      <button className="btn btn-primary mt-2" onClick={() => void load()}>Try again</button>
    </div>
  );
}
