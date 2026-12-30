import Database from 'better-sqlite3';

export type TekonDatabase = Database.Database & {
  markClosed: () => void;
  isClosed: () => boolean;
};

export interface OpenTekonDatabaseOptions {
  filename: string;
  /** When true, passes SQLite `fileMustExist: true` (no O_CREAT) so background readers NEVER create empty DBs. */
  fileMustExist?: boolean;
}

export function openTekonDatabase(
  options: OpenTekonDatabaseOptions,
): TekonDatabase {
  const db = (
    options.fileMustExist
      ? new Database(options.filename, { fileMustExist: true })
      : new Database(options.filename)
  ) as TekonDatabase;
  let closed = false;

  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.markClosed = () => {
    closed = true;
  };
  db.isClosed = () => closed;

  const origPrepare = db.prepare.bind(db);
  // @ts-expect-error - wrapping prepare to enforce write fence when database is closed
  db.prepare = function (source: string) {
    const stmt = origPrepare(source);
    const origRun = stmt.run.bind(stmt);
    stmt.run = function (...args: unknown[]) {
      if (closed) {
        throw new Error('Database is closed for writes (shutdown fence active)');
      }
      return origRun(...args);
    };
    return stmt;
  };

  const origExec = db.exec.bind(db);
  db.exec = function (source: string) {
    if (closed) {
      throw new Error('Database is closed for writes (shutdown fence active)');
    }
    return origExec(source);
  };

  return db;
}
