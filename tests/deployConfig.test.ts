import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const deployFiles = [
  'Dockerfile',
  'nginx.conf',
  'docker-compose.oracle.yml',
  'qot-server.service',
  'deploy_to_oracle.ps1',
  'README_ORACLE_CF.md',
] as const;

function readDeployFile(filename: (typeof deployFiles)[number]): string {
  return readFileSync(new URL(`../deploy/${filename}`, import.meta.url), 'utf8');
}

function readService(compose: string, name: 'qot-server' | 'qot-web' | 'cloudflared'): string {
  const declaration = new RegExp(`^ {2}${name}:\\r?\\n((?:^ {4}[^\\n]*\\n|^\\r?\\n)*)`, 'm');
  const block = declaration.exec(compose)?.[1];
  if (block === undefined || block === '') throw new Error(`Missing Compose service ${name}`);
  return block;
}

describe('OCI and Cloudflare deployment configuration', () => {
  it.each(deployFiles)('keeps %s free of literal credentials', (filename) => {
    const content = readDeployFile(filename);

    expect(content).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/);
    expect(content).not.toMatch(/\b(?:ghp_[a-z0-9]{36,}|eyJ[a-z0-9_-]{40,})\b/i);
    expect(content).not.toMatch(/https?:\/\/[^\s/@:]+:[^\s/@]+@/i);

    const assignments = content.matchAll(
      /^[ \t]*(?:(?:ENV|ARG|export)[ \t]+|Environment=)?(?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[ \t]*[:=][ \t]*([^\r\n]*)/gm,
    );
    for (const [, value] of assignments) {
      expect(value?.trim()).toMatch(/^(?:"\$\{[A-Z0-9_]+:\?[^}]+\}"|\$\{[A-Z0-9_]+:\?[^}]+\})$/);
    }
  });

  it('uses read-only services, drops capabilities, and keeps one pit_ledgers writer', () => {
    const compose = readDeployFile('docker-compose.oracle.yml');
    const server = readService(compose, 'qot-server');

    for (const name of ['qot-server', 'qot-web', 'cloudflared'] as const) {
      const service = readService(compose, name);
      expect(service).toMatch(/^ {4}read_only: true\s*$/m);
      expect(service).toMatch(/^ {4}cap_drop: \[ALL\]\s*$/m);
      expect(service).toMatch(/^ {4}security_opt: \[no-new-privileges:true\]\s*$/m);
    }
    expect(server).toMatch(/^ {4}deploy:\r?\n {6}replicas: 1\s*$/m);
    expect(server).toContain('qot_data:/app/data');
    expect(server).toContain('qot_cache:/app/.cache');
    expect(server).toContain('${ALLOWED_ORIGINS:?Set ALLOWED_ORIGINS}');
  });

  it('publishes no host ports and keeps the web service on the internal network', () => {
    const compose = readDeployFile('docker-compose.oracle.yml');

    expect(compose).not.toMatch(/^\s*(?:ports|network_mode)\s*:/m);
    expect(compose).toMatch(/^ {2}qot_internal:\r?\n {4}internal: true\s*$/m);
    expect(compose).toMatch(/^ {2}qot_egress:\r?\n {4}driver: bridge\s*$/m);
    expect(readService(compose, 'qot-web')).toMatch(/^ {4}networks: \[qot_internal\]\s*$/m);
    expect(readService(compose, 'cloudflared')).toMatch(/^ {4}image: cloudflare\/cloudflared:\d+\.\d+\.\d+\s*$/m);
  });

  it('allows the market worker and forwards WebSocket headers without altering the URI', () => {
    const nginx = readDeployFile('nginx.conf');
    const upgrade = /location = \/ws \{([^}]+)\}/.exec(nginx)?.[1];

    expect(nginx).toMatch(/add_header Content-Security-Policy "[^"\r\n]*worker-src 'self' blob:;/);
    expect(upgrade).toContain('proxy_pass http://qot-server:8787;');
    expect(upgrade).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(upgrade).toContain('proxy_set_header Connection $qot_connection_upgrade;');
    expect(upgrade).toContain('proxy_set_header Origin $http_origin;');
    expect(upgrade).toContain('proxy_buffering off;');
  });

  it('packages all compiled modules and skips .env files and private directories', () => {
    const packager = readDeployFile('deploy_to_oracle.ps1');

    expect(packager).toContain("$allowedPaths = @('dist', 'web/dist', 'package.json', 'package-lock.json', 'deploy')");
    expect(packager).toContain("$excludedNames = @('data', '.cache', 'research', 'node_modules', '.git')");
    expect(packager).toContain("$compiledDataPath = Join-Path (Join-Path $repoRoot 'dist') 'data'");
    expect(packager).toMatch(/if \(\$item\.Name -like '\.env\*' -or \(\$item\.Name -in \$excludedNames -and \$item\.FullName -cne \$compiledDataPath\)\) \{\s+continue/);
    expect(packager).toMatch(/if \(\$DryRun\) \{[^}]*return\s*\}/);
    expect(packager).toContain('-Algorithm SHA256');
  });
});
