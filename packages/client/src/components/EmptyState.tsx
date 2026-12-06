import type { ReactNode, SVGProps } from 'react';

/*
  The "nothing here yet" panel, shared by the four places that had grown their
  own. They had drifted into three different type scales, and two of them set
  the hint at `text-[10px] opacity-60` — which takes ink-muted from 5.3:1 down
  to roughly 2.5:1 and undoes the contrast the token was chosen for. An empty
  screen is the one place a first-time user reads every word, so it is the last
  place to render text at 10px and 60% opacity.

  `hint` is a full sentence saying what the thing is for. It is not a caption
  pointing at a button — the button is already on screen.
*/
export function EmptyState({
  icon: Icon,
  title,
  hint,
}: {
  icon?: (props: SVGProps<SVGSVGElement>) => ReactNode;
  title: string;
  hint?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-7 text-center">
      {Icon && (
        <span className="grid size-12 place-items-center rounded-2xl bg-dark-card border border-dark-border mb-2">
          <Icon className="size-6 text-peer-400" />
        </span>
      )}
      <p className="font-display text-xl text-ink-primary">{title}</p>
      {hint && <p className="max-w-[34ch] text-sm leading-relaxed text-ink-muted">{hint}</p>}
    </div>
  );
}
