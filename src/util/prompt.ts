/**
 * 隐藏输入的密码提示 (对齐 psql -W 行为)
 */

import readline from 'readline';

/** 密码提示串 (对齐 psql: "Password for user <user>: "; 无 user 时退回 "Password: ")  */
export function passwordPrompt(user?: string): string {
  return user ? `Password for user ${user}: ` : 'Password: ';
}

export async function promptPassword(user?: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'password required but stdin is not a TTY. Set DMPASSWORD env or provide it in the config file.'
    );
  }

  const prompt = passwordPrompt(user);

  return new Promise<string>((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    // 屏蔽回显: 只输出提示串本身，吞掉输入按键
    const rlAny = rl as unknown as {
      _writeToOutput: (s: string) => void;
      output: NodeJS.WritableStream;
    };
    rlAny._writeToOutput = (str: string) => {
      if (str.includes(prompt)) {
        rlAny.output.write(prompt);
      }
      // 其余 (用户击键) 不回显
    };

    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}
