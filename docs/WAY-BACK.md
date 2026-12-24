# The way back

If the website is wrong after the switch, go back first and look for the reason afterwards.

1. **At once:** in Vercel, open the project `legacy_site`, then Deployments, choose the last deployment that was live
   before the switch, and press **Instant Rollback**. legacyai.space shows it within a minute. Everything in it, Easy
   Street's part included, answers as it did, because its records are not deleted by the switch.
2. **Turn the timed jobs of one side off.** The old deployment has 15 of them. If the office's own hosting runs them
   too, stop those there, or customers and Douglas hear everything twice.
3. **In the repository:** revert the merge (`git revert -m 1 <merge>`), and let Douglas merge that. A rollback in Vercel
   stops new merges from going live until the rollback is undone there.

What a way back does not undo: inquiries, bookings and texting agreements made meanwhile. They stay, in the same tables,
because this change neither renames nor removes a table.
