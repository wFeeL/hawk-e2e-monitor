import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect } from 'vitest';

const execute = promisify(execFile);

/** Commands for working with a local Docker test container. */
interface DockerCommands {
  /**
   * Runs a Docker command.
   * @param args Arguments after `docker`.
   * @returns Trimmed standard output.
   */
  run(args: string[]): Promise<string>;
  /**
   * Stops the test container and checks the entry point's exit code.
   * @param name Name of the test container.
   * @param graceSeconds Seconds before Docker sends SIGKILL.
   */
  stop(name: string, graceSeconds: number): Promise<void>;
}

/**
 * Creates commands that use the same local Docker context and timeout.
 * @param cwd Working directory for the Docker CLI.
 * @param timeout Command timeout in milliseconds.
 * @returns Commands bound to these options.
 */
export function createDockerCommands(cwd: string, timeout: number): DockerCommands {
  const run: DockerCommands['run'] = async (args) => {
    const { stdout } = await execute('docker', args, { cwd,
      timeout });

    return stdout.trim();
  };

  const stop: DockerCommands['stop'] = async (name, graceSeconds) => {
    await run(['stop', '--time', String(graceSeconds), name]);
    expect(await run(['inspect', '--format', '{{.State.ExitCode}}', name])).toBe('0');
  };

  return { run,
    stop };
}
