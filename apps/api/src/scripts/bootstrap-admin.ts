/**
 * Manual, one-time command that creates the first administrator.
 *
 *   pnpm --filter @healthcare/api build
 *   BOOTSTRAP_ADMIN_EMAIL=... BOOTSTRAP_ADMIN_PASSWORD=... \
 *   BOOTSTRAP_ADMIN_FIRST_NAME=... BOOTSTRAP_ADMIN_LAST_NAME=... \
 *   pnpm --filter @healthcare/api bootstrap:admin
 *
 * It runs only when invoked: nothing in the build, migration, startup or seed
 * imports this file. See README.md ("First administrator") for the full procedure.
 */
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../auth/password.js";
import { runBootstrap, type BootstrapStore } from "./bootstrap-admin.logic.js";

// No Prisma logging: its error output can include submitted values.
const prisma = new PrismaClient({ log: [] });

const store: BootstrapStore = {
  transaction: (fn) =>
    prisma.$transaction(
      (tx) =>
        fn({
          countAdmins: () => tx.user.count({ where: { role: "ADMIN" } }),
          findUserByEmail: (email) => tx.user.findUnique({ where: { email }, select: { id: true } }),
          createAdmin: (data) =>
            tx.user.create({
              data: { ...data, role: "ADMIN", isActive: true },
              select: { id: true },
            }),
        }),
      { isolationLevel: "Serializable" }
    ),
  disconnect: () => prisma.$disconnect(),
};

runBootstrap(process.env, {
  hash: hashPassword,
  store,
  log: (m) => console.log(m),
  error: (m) => console.error(m),
}).then((code) => {
  process.exitCode = code;
});
