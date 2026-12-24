import { Subject } from 'rxjs';

// An edit reaches the record before its queue row exists. The contact clearer must
// leave the typed value alone in between.
const edits = new Set<{ recordId: string }>();
export const editStarts = new Subject<string>();

export function openEdits(): string[] {
	return Array.from(edits, (edit) => edit.recordId);
}

export async function whileEditing<T>(recordId: string, edit: () => Promise<T>): Promise<T> {
	const mark = { recordId };
	edits.add(mark);
	try {
		editStarts.next(recordId);
		return await edit();
	} finally {
		edits.delete(mark);
	}
}
