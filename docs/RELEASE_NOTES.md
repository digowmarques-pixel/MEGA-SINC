## Mega Sinc 1.7.2

Sincronização automática de múltiplas câmeras e gravadores pelo áudio.

### Downloads
| Arquivo | Para |
|---|---|
| `MegaSinc-macOS-arm64.dmg` | Mac M1, M2, M3, M4 |
| `MegaSinc-macOS-x86_64.dmg` | Mac Intel |
| `MegaSinc-Setup-1.7.2.exe` | Windows (instalador) |
| `MegaSinc-Windows-x64-portable.zip` | Windows (sem instalar) |
| `MegaSinc-Premiere-Panel-1.7.2.zip` | Painel do Premiere (instalação manual) |

### Primeira abertura
- **Mac:** abra o `.dmg`, arraste o Mega Sinc para Aplicativos e, na primeira vez, clique com o botão direito no app → **Abrir** → **Abrir**.
- **Windows:** se o SmartScreen avisar, clique em **Mais informações → Executar assim mesmo**.

### Correções da 1.7.2 (mídia em servidor)
- A análise em segundo plano **pausa sozinha enquanto você dá play ou arrasta a agulha** no Premiere e volta uns segundos depois de parar, continuando do arquivo onde estava.
- Mídia em servidor de rede (`\\servidor\...`, unidade mapeada ou volume SMB no Mac) é detectada e a leitura em segundo plano cai para ~12 MB/s, deixando a rede livre para o Premiere.

### Correções da 1.7.1 (Premiere travando no Windows)
- Painel: a análise em segundo plano lia a timeline inteira do Premiere a cada 4 segundos, mesmo sem mudança nenhuma. Como os scripts do painel rodam junto com a interface do Premiere, em sequências grandes isso causava engasgos e travadas. Agora o painel só confere uma "assinatura" leve (quantos clipes há em cada trilha) e lê a timeline uma única vez quando ela muda e para de mexer.
- Análise em segundo plano bem mais leve: um arquivo por vez, prioridade mínima de CPU **e de disco** (no Windows, modo de segundo plano do sistema) e leitura limitada a ~30 MB/s, para não disputar a mídia com o play do Premiere — principalmente com mídia em servidor de rede.
- Clicar em **Sincronizar** continua usando velocidade total.

### Novidades da 1.7.0
- Painel: **aviso de versão nova**. Quando sair uma atualização, aparece uma faixa amarela no topo com o botão **Baixar**; em ⚙ Configurações → Versão dá para procurar na hora. O ✕ esconde o aviso até a próxima versão.
- Painel: novo ajuste **Canais das câmeras** no relatório: **Todos**, **Só 1 e 2** ou **Só o 1**. As trilhas dos outros canais somem e a timeline fica mais limpa (ex.: duas câmeras em A1–A4 em vez de A1–A8). Ajustável ao vivo e lembrado para as próximas vezes.
- Painel: todas as trilhas de áudio ganham nome (CAM 01, CAM 01 · 2…) e os nomes acompanham a remoção de trilhas vazias (antes podiam ficar trocados com o áudio das câmeras apagado).

### Novidades da 1.6.2
- Painel: novo ajuste **Espaços vazios** no relatório. Em **Fechados** (padrão), cada grupo de clipes que gravou junto é encostado no anterior com 2 s de respiro, sem mudar a sincronia dentro do grupo; acaba aquela sequência espalhada por 30 min com buracos. **Tempo real** mantém as posições pelo horário real da gravação. Dá para trocar ao vivo depois de sincronizar.

### Correções da 1.6.1
- Painel: no Premiere a cópia de segurança da sequência ficava ativa e as trilhas novas eram criadas nela (erro "fora da trilha esperada"); agora a sequência sincronizada volta a ser a ativa antes de mexer nas trilhas
- Uma única cópia "(original)" por sequência, guardada na bin "Mega Sinc – originais" (não acumula "Cópia de Cópia de…")
- Segunda tentativa de criar trilhas e orientação no relatório se o Premiere não permitir

### Novidades da 1.6 (painel do Premiere)
- **Visual compacto**: um botão grande SINCRONIZAR; relatório depois da sincronia; configurações na engrenagem
- **Análise em segundo plano**: o painel "ouve" os clipes assim que entram na sequência — o clique sincroniza em segundos
- **Ajustes ao vivo** no relatório: áudio das câmeras (Mantido/Mudo/Apagado), áudio dos gravadores cortado ao vídeo (experimental), Sincronizada/Original, ordem e cor das trilhas por aparelho
- **Criar multicâmera** com um clique (sequência aninhada; ativa por script quando a versão permitir)
- Análise salva: ver tamanho e limpar

### Novidades da 1.5
- **Sincronia só pelo áudio mais forte**: correspondências fracas (pouca sobreposição, áudio baixo) são aceitas quando a análise fina (GCC-PHAT) confirma o alinhamento
- **Grupos isolados**: pares/grupos que sincronizam entre si, mas não têm áudio em comum com o resto, vão para a timeline em blocos separados ("bloco 2", "bloco 3"…), já sincronizados — em vez de ficarem vermelhos
- **Painel (modo Timeline)**: câmeras com vários canais de áudio (ex.: 4 canais) ganham um bloco de trilhas próprio (CAM 01 em V1/A1–A4, CAM 02 em V2/A5–A8, gravador depois); conferência de trilha ao final; aparelhos em ordem de nome
- Horário das câmeras agora é opcional e desligado por padrão no painel
- Corrigidos acentos quebrados no relatório do painel no Windows

### Novidades da 1.4
- **Painel do Premiere — modo Timeline**: jogue todos os clipes numa sequência, clique em Sincronizar e o Mega Sinc reorganiza essa mesma sequência (uma trilha por câmera/gravador, tudo sincronizado, sem duplicar clipes no projeto)
- Os que não sincronizarem vão para o fim, com ✖ no nome e marcador vermelho; cópia da sequência original guardada antes

### Novidades da 1.3
- **Painel do Adobe Premiere Pro**: selecione clipes ou bins no Projeto, clique em Sincronizar e a sequência sincronizada é criada e aberta no Premiere; relatório com falhas em vermelho
- Instalação do painel pelo app (Ajuda › Instalar painel do Premiere Pro…) ou pelo instalador do Windows

### Novidades da 1.2
- **Duas ou mais câmeras sem gravador** (muitos clipes curtos): usa o horário de gravação de cada câmera para descartar correspondências falsas (ex.: música repetitiva), procurar clipes difíceis perto da posição prevista e posicionar pares/grupos isolados — sem sobreposições impossíveis na mesma câmera
- Clipes sem áudio em comum com nenhuma outra câmera ficam **listrados**, posicionados pelo horário
- Avisos vão para o painel Detalhes (sem janelas travando a tela)
- Faixas com prefixo curto (ex.: "P1458…") recebem o nome da pasta (ex.: "CAM 01")

### Novidades da 1.1
- **Player**: ▶ Ouvir (barra de espaço) toca a timeline sincronizada; M (mudo) e S (solo) por faixa
- **Ajuste manual**: arraste clipes na horizontal, posicione os vermelhos à mão, ← → move 1 quadro, Ctrl+Z desfaz
- **Timecode**: sincronizar só por timecode ou áudio + timecode
- **Canal de análise** por faixa (ex.: lapela no canal 2)
- **Multicâmera**: clipe multicâmera para Final Cut Pro e DaVinci Resolve; opção de silenciar o áudio das câmeras

### Recursos
- Agrupamento automático por câmera/gravador
- Sincronização com precisão abaixo de 1 ms e detecção/correção de drift
- Exporta XML para Premiere Pro, FCPXML para Final Cut Pro e DaVinci Resolve
- Gera vídeos com o áudio do gravador já sincronizado
- Clipes que não sincronizam ficam destacados em vermelho
