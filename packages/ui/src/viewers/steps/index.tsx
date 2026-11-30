// SPIKE. Stepped diagrams: ```imermaid blocks and .immd files (interactive Mermaid), a Mermaid diagram and the steps to walk it
// through. Only this stub loads with leaf; the view (and the YAML parser) arrive the first
// time one appears, and Mermaid after that.
import { lazy, Suspense } from 'react';
import type { Viewer, ViewerProps } from '../types.js';
import { track } from '../../render/progress.js';
import { load } from '../../render/connection.js';

const StepsView = lazy(() => track(load(() => import('./StepsView.js'))));
const Pending = () => <div className="leaf-diagram leaf-diagram-pending" aria-busy="true" />;
const View = (p: ViewerProps) => (
  <Suspense fallback={<Pending />}>
    <StepsView {...p} />
  </Suspense>
);

export const steps: Viewer = {
  id: 'steps',
  matches: { ext: ['.immd'], lang: ['imermaid'] },
  Inline: View,
  Rich: View,
  stage: { pan: true, zoom: true, draw: true },
};
