/**
 * Bump whenever unit selection, signature normalization or token normalization changes.
 * It is part of every cache key and is sent with every upload, because a change here
 * changes functionIds or bodyHashes. (2: units gained `bodyStartRel`; ids and hashes unchanged,
 * the bump only invalidates cached inventories.)
 */
export const SCANNER_VERSION = '2';
