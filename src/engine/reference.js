'use strict';

// Spec 5.1 step 1: an EMA of mid with a half-life in minutes, on the chain's clock, seeded
// from the first good mid. Pure; the caller persists the result in state.ref.
function updateRef(prevRef, mid, blockTime, halfLifeMin) {
  if (!(Number.isFinite(mid) && mid > 0)) return prevRef ? { ...prevRef } : null;
  if (!prevRef || !(prevRef.value > 0)) return { value: mid, blockTime };
  const dt = blockTime - prevRef.blockTime;
  if (!(dt > 0)) return { ...prevRef };
  const alpha = 1 - 2 ** (-dt / (halfLifeMin * 60));
  return { value: prevRef.value + alpha * (mid - prevRef.value), blockTime };
}

module.exports = { updateRef };
