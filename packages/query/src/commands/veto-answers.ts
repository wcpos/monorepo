/** A reload forgets the answer, so the till safely refuses a zero credit again. */
export interface VetoAnswer {
	revision: string;
	detail: unknown;
}

const answers = new Map<string, VetoAnswer>();

export function recordVetoAnswer(orderUuid: string, answer: VetoAnswer): void {
	answers.set(orderUuid, answer);
}

export function readVetoAnswer(orderUuid: string): VetoAnswer | undefined {
	return answers.get(orderUuid);
}

export function forgetVetoAnswers(): void {
	answers.clear();
}
