- **A project's workers keep their conversations** (w11567, for lothsahn): the workers of a project with its own folder on a
  computer started on the person's `~/.claude`, because that project's folder never got the agent plugins. Their fence lets
  them write nothing there, so their conversation was never saved and was lost at the first stop. They now always start in
  their own project's folder, which gets its plugins from the computer's main one, and a session whose conversation is not
  being saved says so while it still runs.
