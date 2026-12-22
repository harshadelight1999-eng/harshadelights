/**
 * Scheduled PhonePe reconciliation.
 * Runs on a fixed interval (unref'd timer) and never overlaps: a tick is skipped
 * while the previous tick is still running. Also retries ERPNext sync for
 * COMPLETED payments that were not synced yet (handled inside reconcile()).
 */

const { logger: defaultLogger } = require('../../utils/logger');

function startReconciliationJob({
  getService,
  intervalMs = 120000,
  logger = defaultLogger,
  runOnStart = false
} = {}) {
  let running = false;
  let timer = null;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const service = getService();
      if (!service) return;
      const summary = await service.reconcile();
      if (summary.checked > 0 || summary.erpSynced > 0 || summary.errors > 0 || summary.erpErrors > 0) {
        logger.info('PhonePe reconciliation tick complete', summary);
      }
    } catch (error) {
      logger.warn('PhonePe reconciliation tick skipped', {
        code: error && error.code,
        message: error && error.message
      });
    } finally {
      running = false;
    }
  };

  timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  if (runOnStart) tick();

  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
    tick,
    isRunning: () => running
  };
}

module.exports = { startReconciliationJob };
