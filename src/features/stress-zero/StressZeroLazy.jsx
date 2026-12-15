import { Suspense, lazy } from "react";

// Loaded on first use so the Stress Zero screen stays out of the main bundle.
const Surface = lazy(() => import("./StressZeroSurface.jsx").then((module) => ({ default: module.StressZeroSurface })));

export function StressZeroSurface(props) {
  return (
    <Suspense fallback={null}>
      <Surface {...props} />
    </Suspense>
  );
}
