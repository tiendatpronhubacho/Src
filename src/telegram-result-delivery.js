const DELIVERY_FAILURE_MESSAGE = "本轮已执行完成，但结果消息发送失败。对话和文件仍保留，可以发送“显示上一轮结果”，无需重新执行任务。";

/** A saved model result must never become a failed execution because delivery failed. */
export async function deliverTelegramResult({
	display, text, outputs, isCurrent = () => true, notifyFailure, onError = () => {}, afterDelivery = async () => {},
}) {
	async function report(error, stage) {
		try { await onError(error, stage); } catch { /* Diagnostics cannot replace the delivery outcome. */ }
	}

	if (!isCurrent()) return { delivered: false };
	try {
		await display.finish(text, { outputs });
	} catch (error) {
		await report(error, "delivery");
		const retrySec = Number(error?.response?.parameters?.retry_after || 0);
		const longFlood = (error?.response?.error_code === 429 || error?.code === 429) && retrySec > 15;
		if (isCurrent() && !longFlood) {
			try { await notifyFailure(DELIVERY_FAILURE_MESSAGE); }
			catch (noticeError) { await report(noticeError, "notice"); }
		}
		return { delivered: false };
	}

	if (isCurrent()) {
		try { await afterDelivery(); }
		catch (error) { await report(error, "notice"); }
	}
	return { delivered: true };
}
