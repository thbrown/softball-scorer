import { LiveSolver } from './live-solver';
import type { FromSolver, ToSolver } from './types';

const scope = self as unknown as {
  onmessage: (ev: MessageEvent<ToSolver>) => void;
  postMessage: (message: FromSolver) => void;
};

const newSolver = () => new LiveSolver((message) => scope.postMessage(message));
let solver = newSolver();

scope.onmessage = ({ data }) => {
  switch (data.type) {
    case 'start':
      solver = newSolver();
      solver.start(data.height, data.fps, data.field);
      break;
    case 'report':
      solver.see(data.report);
      break;
    case 'sky':
      solver.seeSky(data.report);
      break;
    case 'crack':
      solver.hear(data.crack);
      break;
    case 'stack':
      solver.findBases(data.stack);
      break;
    case 'field':
      solver.setField(data.field);
      break;
    case 'marks':
      solver.setMarks(data.marks);
      break;
    case 'finish':
      solver.finish();
      scope.postMessage({ type: 'finished' });
      break;
  }
};
