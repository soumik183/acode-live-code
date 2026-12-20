/**
 * Pure hierarchical file tree builder for Live Code's shared workspace.
 * Transforms flat normalized paths into a sorted folder-first tree with
 * recursive file counts and byte totals.
 */

export interface TreeFileEntry {
	path: string;
	byteLength: number;
}

export interface FileTreeFolderNode {
	kind: "folder";
	name: string;
	path: string;
	children: FileTreeNode[];
	fileCount: number;
	totalBytes: number;
}

export interface FileTreeFileNode {
	kind: "file";
	name: string;
	path: string;
	byteLength: number;
}

export type FileTreeNode = FileTreeFolderNode | FileTreeFileNode;

interface MutableFolder {
	name: string;
	path: string;
	folders: Map<string, MutableFolder>;
	files: FileTreeFileNode[];
}

function finalizeFolder(folder: MutableFolder): FileTreeFolderNode {
	const childFolders = Array.from(folder.folders.values())
		.map(finalizeFolder)
		.sort((a, b) => a.name.localeCompare(b.name));

	const childFiles = [...folder.files].sort((a, b) => a.name.localeCompare(b.name));

	let fileCount = childFiles.length;
	let totalBytes = 0;
	for (const f of childFiles) totalBytes += f.byteLength;
	for (const sub of childFolders) {
		fileCount += sub.fileCount;
		totalBytes += sub.totalBytes;
	}

	return {
		kind: "folder",
		name: folder.name,
		path: folder.path,
		children: [...childFolders, ...childFiles],
		fileCount,
		totalBytes,
	};
}

export function buildFileTree(entries: readonly TreeFileEntry[]): FileTreeNode[] {
	const root: MutableFolder = {
		name: "",
		path: "",
		folders: new Map(),
		files: [],
	};

	for (const entry of entries) {
		const parts = entry.path.split("/").filter(Boolean);
		if (parts.length === 0) continue;

		let current = root;
		let runningPath = "";
		for (let i = 0; i < parts.length - 1; i++) {
			const seg = parts[i];
			runningPath = runningPath ? `${runningPath}/${seg}` : seg;
			let next = current.folders.get(seg);
			if (!next) {
				next = {
					name: seg,
					path: runningPath,
					folders: new Map(),
					files: [],
				};
				current.folders.set(seg, next);
			}
			current = next;
		}

		current.files.push({
			kind: "file",
			name: parts[parts.length - 1],
			path: entry.path,
			byteLength: entry.byteLength,
		});
	}

	return finalizeFolder(root).children;
}

export function collectParentDirs(relPath: string): string[] {
	const parts = relPath.split("/").filter(Boolean);
	const dirs: string[] = [];
	let current = "";
	for (let i = 0; i < parts.length - 1; i++) {
		current = current ? `${current}/${parts[i]}` : parts[i];
		dirs.push(current);
	}
	return dirs;
}

export function countAllFolders(nodes: readonly FileTreeNode[]): number {
	let count = 0;
	for (const node of nodes) {
		if (node.kind === "folder") {
			count += 1 + countAllFolders(node.children);
		}
	}
	return count;
}
