# Clean Select

Limpador profissional para Android/Termux: temporários, caches, logs, sobras de apps e duplicatas.
TypeScript/Node.js **sem dependências externas** e sem `node_modules` do próprio projeto.

## Instalar no Termux

```sh
pkg install nodejs termux-api
termux-setup-storage
cd clean-select
node src/main.ts --doctor
```

## Usar

```sh
node src/main.ts                 # menu visual interativo
node src/main.ts --scan          # simulação: não apaga nada
node src/main.ts --apply         # mostra a simulação e pede UMA confirmação
node src/main.ts --apply --yes   # aplica sem perguntar
node src/main.ts --perfil diario --apply
node src/main.ts --dup --auto --apply
node src/main.ts --restore <id>
node src/main.ts --stats
```

Flags principais: `--dry-run`, `--yes`, `--verbose`, `--debug`, `--quiet`,
`--only=<letras>`, `--skip=<letras>`, `--root=<pasta>`, `--menu`.

## Saída limpa

- Dry-run é o padrão.
- O terminal mostra uma linha de progresso atualizada no lugar, sem uma linha por arquivo.
- O resumo final mostra analisados, removidos, espaço liberado, duplicatas, erros e tempo.
- Detalhes por arquivo ficam em relatório; logs detalhados ficam em
  `~/.clean_select/logs/AAAA-MM-DD.log` com retenção de 7 dias.
- Cores ANSI próprias; respeita `NO_COLOR` e desativa animação fora de TTY.

## Segurança

- Tudo que é removido passa por `~/.clean_select/trash` antes da exclusão definitiva.
- Sessões, credenciais, bancos ativos, `.git`, código, DCIM/Camera e dados essenciais são intocáveis.
- Symlinks nunca são seguidos; erros `EACCES/ENOENT/EBUSY` são contados e não derrubam o programa.
- Lock impede duas execuções simultâneas; `SIGINT/SIGTERM` param com resumo parcial.
- Duplicatas passam por tamanho → hash parcial → hash completo → comparação byte a byte.

## Regras

As regras ficam em `rules.json`, separadas da lógica. `reference/dirs.txt` é o mapa real de
pastas do armazenamento usado para calibrar categorias. Guia completo: [`COMO-USAR.md`](COMO-USAR.md).

## Testes

```sh
node --test test/*.ts
```
