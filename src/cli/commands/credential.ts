import { selectMany, terminalSelection } from '../selection.ts';
import { selectResource } from './selection.ts';
import type { Command } from 'commander';
import { Option } from 'commander';
import { ROLES } from '../../roles.ts';
import { collectList, loadCfg, print, request } from './context.ts';
import { decodeCredential, writeFileDurable } from '../../pki.ts';
import { errMessage } from '../../errors.ts';
import { err, out } from '../runtime.ts';
import type { CliRuntime } from '../runtime.ts';

export function registerCredential(rt: CliRuntime, program: Command): void {
  const credential = program
    .command('credential')
    .description('create, list and revoke operator credentials');
  credential
    .command('create <name>')
    .description(
      'create a named operator credential for CI or a teammate; it is printed once, control keeps no copy of its private key, and it expires after one year at most',
    )
    .addOption(
      new Option(
        '--role <role>',
        'read: status and listings; deploy: read plus deploy, rollback, cancel, restart, logs; admin: everything',
      )
        .choices(ROLES)
        .makeOptionMandatory(),
    )
    .addOption(
      new Option(
        '--project <name>',
        'limit a read or deploy credential to this project; repeat or comma-separate for several',
      )
        .default([] as string[], 'all projects')
        .argParser(collectList),
    )
    .option('--select-projects', 'choose existing projects for the credential scope')
    .option(
      '--raw',
      'print only the credential token on standard output, to pipe into a secret store (tug credential create ci --role deploy --raw | gh secret set TUG_CREDENTIAL)',
    )
    .option(
      '--expires-in-days <n>',
      'expire the credential after this many days (default and maximum: 365)',
    )
    .action(
      async (
        name: string,
        o: {
          role: string;
          project: string[];
          expiresInDays?: string;
          selectProjects?: boolean;
          raw?: boolean;
        },
      ) => {
        if (o.selectProjects) {
          if (o.role === 'admin' || o.project.length)
            throw new Error('--select-projects requires read/deploy role and no --project');
          o.project = await selectMany(
            'Select projects (choose all projects alone for unrestricted access)',
            async () => {
              const { projects } = await request<{ projects: { name: string }[] }>(
                rt,
                'GET',
                '/api/v1/projects',
              );
              return [
                { value: '*', label: 'All projects, including future projects' },
                ...projects.map((project) => ({ value: project.name, label: project.name })),
              ];
            },
            terminalSelection(rt),
          );
          if (o.project.includes('*')) {
            if (o.project.length !== 1) throw new Error('all projects must be selected alone');
            o.project = [];
          }
        }
        const created = await request<{ credential: string }>(rt, 'POST', '/api/v1/credentials', {
          name,
          role: o.role,
          projects: o.project.length ? o.project : undefined,
          expiresInSeconds: o.expiresInDays ? Number(o.expiresInDays) * 86400 : undefined,
        });
        err(
          rt,
          'Store this credential now (for example as the TUG_CREDENTIAL secret in CI); it is not shown again. Replace one by creating a new name, verifying it, then revoking the old name.',
        );
        if (o.raw) out(rt, created.credential);
        else print(rt, created);
      },
    );
  credential
    .command('rotate')
    .description(
      "replace this CLI's own credential with a new key from control's current CA, keeping its name, role, projects and expiry; the old key stops working at once. A credential file is rewritten in place; one from TUG_CREDENTIAL is printed for you to store",
    )
    .option('--raw', 'print only the new credential token (for a TUG_CREDENTIAL secret)')
    .action(async (o: { raw?: boolean }) => {
      const cfg = loadCfg(rt);
      const rotated = await request<{ name: string; credential: string }>(
        rt,
        'POST',
        '/api/v1/credentials/rotate',
        {},
      );
      const credential = decodeCredential(rotated.credential);
      if (cfg.credentialFile) {
        try {
          await writeFileDurable(
            cfg.credentialFile,
            `${JSON.stringify(credential, null, 2)}\n`,
            0o600,
          );
          err(rt, `credential ${rotated.name} rotated; ${cfg.credentialFile} holds the new key`);
          if (!o.raw) return print(rt, { ok: true, name: rotated.name, file: cfg.credentialFile });
        } catch (e) {
          // The old key is already dead: never lose the only copy of the new one.
          err(
            rt,
            `credential ${rotated.name} rotated, but writing ${cfg.credentialFile} failed (${errMessage(e)}); store the credential printed below`,
          );
        }
      } else
        err(
          rt,
          `credential ${rotated.name} rotated; store the credential below now (for example as the TUG_CREDENTIAL secret): the old one no longer works`,
        );
      if (o.raw) out(rt, rotated.credential);
      else print(rt, rotated);
    });
  credential
    .command('list')
    .description(
      'list operator credentials with role, projects, expiry and last use; secrets are never shown',
    )
    .action(async () => print(rt, await request(rt, 'GET', '/api/v1/credentials')));
  credential
    .command('revoke [name]')
    .description(
      'revoke an operator credential immediately; its name stays reserved for the audit trail',
    )
    .action(async (name: string) =>
      print(
        rt,
        await request(
          rt,
          'DELETE',
          `/api/v1/credentials/${encodeURIComponent(await selectResource(rt, name, 'credentials'))}`,
        ),
      ),
    );
}
