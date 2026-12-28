if (process.argv.length !== 3 || !/^[123]$/.test(process.argv[2])) {
  throw new Error('用法 node scripts/scenarios/roles/run.ts <1|2|3>')
}

// A fresh process runs exactly one of the original scenarios. node:test reports
// assertion failures and sets its exit status even when launched without --test.
process.env.MAXFO_ROLE_QUEUE = process.argv[2]
await import('../../../tests/role-guidance.test.ts')
