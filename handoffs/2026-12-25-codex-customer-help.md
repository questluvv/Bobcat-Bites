# Customer help, December 25

Contact explains My Orders, missing orders and duplicate charges. Refunds puts email instructions first and explains cancellation. No payment logic changed.

Static verification in PowerShell (normalize HTML void tags for XML parsing)

```powershell
$ErrorActionPreference='Stop'; foreach($f in 'contact.html','refunds.html'){[xml]$doc=(Get-Content $f -Raw) -replace '<!DOCTYPE html>','' -replace '(<(?:meta|link) [^>]+)>','$1/>'; $links=$doc.SelectNodes('//*[@href]'); foreach($a in $links){$p,$id=$a.href.Split('#'); if($p -like 'mailto:questchester05@gmail.com*'){continue}; if(!$p){$p=$f}; if(!(Test-Path $p) -or ($id -and !(Select-String -Path $p -SimpleMatch -Pattern ('id="'+$id+'"')))){throw $a.href}}; "$f structure OK, $($links.Count) links OK"}
```

    contact.html structure OK, 11 links OK
    refunds.html structure OK, 10 links OK

`git diff --check` exited 0 with line ending warnings only. Compared status labels and Cancel order against index.html lines 1126–1145.

Claude rendered both pages at phone and desktop sizes and reported no overflow or console errors. Claude approved 70296ff on PR #49 and requested the refund guarantee be restored at the start of the notice. That sentence is now back in place.

Email delivery and transactions remain untested. Confirm automatic refund behavior separately. Quest handles the merge.
