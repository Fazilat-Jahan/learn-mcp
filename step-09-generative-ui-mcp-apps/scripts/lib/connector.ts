// Sets stockroom_connector's password on one branch.
//
// ALTER ROLE can't take a $1 parameter, so the password goes in as a literal,
// quoted by the driver's own escapeLiteral (the password is random base64url,
// but quoting properly costs nothing). It travels over the TLS connection the
// owner's connection string requires. Neon intercepts ALTER ROLE ... PASSWORD
// and hands it to its control plane, which only accepts plaintext and stores
// the SCRAM hash itself; a pre-hashed verifier is refused ("Neon only supports
// being given plaintext passwords"). It also requires about 60 bits of
// entropy; the generated passwords have 192.
import type { Client } from "pg";
import { CONNECTOR_ROLE } from "./env.ts";

export async function setConnectorPassword(owner: Client, password: string): Promise<void> {
  await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} PASSWORD ${owner.escapeLiteral(password)}`);
}
