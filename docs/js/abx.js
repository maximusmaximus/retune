// Statistical Blind A/B/X listening test helper (exact log-space binomial p-value).

function logGamma(z) {
  // Lanczos approximation (accurate to ~1e-12 for z > 0).
  const p = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  let x = 0.99999999999980993;
  const t = z - 1;
  for (let i = 0; i < p.length; i += 1) {
    x += p[i] / (t + i + 1);
  }
  const w = t + p.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (t + 0.5) * Math.log(w) - w + Math.log(x);
}

export function abxBinomialPValue(correct, trials) {
  if (!Number.isInteger(trials) || trials < 0) {
    throw new RangeError("trials must be a non-negative integer");
  }
  if (!Number.isInteger(correct) || correct < 0 || correct > trials) {
    throw new RangeError("correct must be an integer in [0, trials]");
  }
  if (trials === 0) return 1;
  const logDenom = trials * Math.log(2);
  let sum = 0;
  for (let k = correct; k <= trials; k += 1) {
    const lp = logGamma(trials + 1) - logGamma(k + 1) - logGamma(trials - k + 1) - logDenom;
    sum += Math.exp(lp);
  }
  return Math.min(1, Math.max(0, sum));
}

export function createAbxSession(rng = Math.random) {
  let correct = 0;
  let trials = 0;
  let streak = 0;
  let currentX = rng() < 0.5 ? "A" : "B";
  let lastGuess = null;

  function pickNext() {
    currentX = rng() < 0.5 ? "A" : "B";
  }

  return {
    getCurrentX: () => currentX,
    getState: () => ({
      correct,
      trials,
      streak,
      accuracy: trials === 0 ? 0 : correct / trials,
      pValue: abxBinomialPValue(correct, trials),
      lastGuess,
    }),
    guess(choice) {
      if (choice !== "A" && choice !== "B") {
        throw new RangeError("choice must be 'A' or 'B'");
      }
      const hit = choice === currentX;
      trials += 1;
      if (hit) {
        correct += 1;
        streak += 1;
      } else {
        streak = 0;
      }
      lastGuess = { choice, actual: currentX, hit };
      pickNext();
      return this.getState();
    },
    reset() {
      correct = 0;
      trials = 0;
      streak = 0;
      lastGuess = null;
      pickNext();
      return this.getState();
    },
  };
}
