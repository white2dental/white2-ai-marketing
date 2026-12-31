/** Never treat a readable cached admin profile as proof of an active Auth session. */
type UserResult = {
  data: { user: { id: string } | null };
  error: { status?: number; code?: string } | null;
};

export async function checkLiveSession(
  expectedUser: string,
  getUser: () => Promise<UserResult>,
): Promise<'valid' | 'invalid' | 'unreachable'> {
  try {
    const { data, error } = await getUser();
    if (error) {
      if (error.code === 'session_not_found' || error.status === 401 || error.status === 403) return 'invalid';
      return 'unreachable';
    }
    return data.user?.id === expectedUser ? 'valid' : 'invalid';
  } catch {
    return 'unreachable';
  }
}
