import { describe, expect, it } from "vitest";
import { buildSshCommand } from "./ssh-options.js";

describe("buildSshCommand", () => {
  it("keeps the existing command shape for plain paths", () => {
    expect(
      buildSshCommand({
        keyPath: "/data/ssh-keys/svc/id_rsa_alice",
        knownHostsPath: "/data/ssh-keys/svc/known_hosts",
      }),
    ).toBe(
      "ssh -i /data/ssh-keys/svc/id_rsa_alice -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"/data/ssh-keys/svc/known_hosts\"' -o BatchMode=yes",
    );
  });

  it("quotes Windows and macOS paths that contain spaces", () => {
    const command = buildSshCommand({
      keyPath: "C:\\Users\\Alice Smith\\.tdai\\ssh\\id_rsa_alice",
      knownHostsPath: "C:\\Users\\Alice Smith\\.tdai\\ssh\\known_hosts",
    });
    expect(command).toBe(
      "ssh -i 'C:\\Users\\Alice Smith\\.tdai\\ssh\\id_rsa_alice' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"C:\\\\Users\\\\Alice Smith\\\\.tdai\\\\ssh\\\\known_hosts\"' -o BatchMode=yes",
    );
    expect(
      buildSshCommand({
        keyPath: "/Volumes/My Drive/ssh/id_rsa_alice",
        knownHostsPath: "/Volumes/My Drive/ssh/known_hosts",
      }),
    ).toBe(
      "ssh -i '/Volumes/My Drive/ssh/id_rsa_alice' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"/Volumes/My Drive/ssh/known_hosts\"' -o BatchMode=yes",
    );
  });

  it("escapes single quotes and quotes a custom ssh binary path", () => {
    expect(
      buildSshCommand(
        {
          keyPath: "C:\\Users\\O'Brien\\.tdai\\id_rsa",
          knownHostsPath: "/tmp/known_hosts",
        },
        "C:\\Program Files\\Git\\usr\\bin\\ssh.exe",
      ),
    ).toBe(
      "'C:\\Program Files\\Git\\usr\\bin\\ssh.exe' -i 'C:\\Users\\O'\\''Brien\\.tdai\\id_rsa' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"/tmp/known_hosts\"' -o BatchMode=yes",
    );
  });

  it("quotes shell metacharacters so they are not expanded", () => {
    expect(
      buildSshCommand({
        keyPath: "/tmp/$HOME/$(touch pwned);`id`/id rsa",
        knownHostsPath: "/tmp/$HOME/$(touch pwned);`id`/known hosts",
      }),
    ).toBe(
      "ssh -i '/tmp/$HOME/$(touch pwned);`id`/id rsa' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"/tmp/$HOME/$(touch pwned);`id`/known hosts\"' -o BatchMode=yes",
    );
  });

  it("escapes double quotes and backslashes inside UserKnownHostsFile", () => {
    expect(
      buildSshCommand({
        keyPath: "/tmp/id key",
        knownHostsPath: '/tmp/known "hosts"\\dir',
      }),
    ).toBe(
      "ssh -i '/tmp/id key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o 'UserKnownHostsFile=\"/tmp/known \\\"hosts\\\"\\\\dir\"' -o BatchMode=yes",
    );
  });
});
